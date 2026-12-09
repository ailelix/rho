{ lib, stdenv, stdenvNoCC, bun }:

let
  root = ../..;
  version = (lib.importJSON (root + "/package.json")).version;
  src = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions (map (p: root + p) [
      "/package.json" "/bun.lock" "/tsconfig.json" "/build.ts" "/example.toml" "/LICENSE"
      "/pkg" "/scripts" "/src" "/web"
    ]);
  };
  target = if stdenv.hostPlatform.isAarch64 then "arm64" else "x64";

  # bun install needs the network, so it runs in a fixed-output derivation. Optional dependencies for every CPU
  # are installed, so one hash serves every system. Update it after bun.lock changes: set lib.fakeHash, build,
  # and copy the hash Nix reports.
  nodeModules = stdenvNoCC.mkDerivation {
    pname = "rho-node-modules";
    inherit version src;
    nativeBuildInputs = [ bun ];
    dontConfigure = true;
    buildPhase = ''
      runHook preBuild
      export HOME=$TMPDIR
      bun install --frozen-lockfile --ignore-scripts --no-progress --cpu="*" --os=linux
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p $out
      cp -R node_modules $out/
      runHook postInstall
    '';
    dontFixup = true;
    outputHashMode = "recursive";
    outputHashAlgo = "sha256";
    outputHash = "sha256-Xn/KZ2P7/b8IyrT7c7DkyQt8yPBHddAWpbssPRii59w=";
  };
in
stdenv.mkDerivation {
  pname = "rho";
  inherit version src;
  nativeBuildInputs = [ bun ];

  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    cp -R ${nodeModules}/node_modules .
    chmod -R u+w node_modules
    bun scripts/check-pi.ts
    TARGET=bun-linux-${target} bun build.ts --no-web
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    install -Dm755 dist/rho-linux-${target} $out/bin/rho
    install -Dm644 LICENSE dist/THIRD_PARTY_NOTICES.md -t $out/share/licenses/rho
    install -Dm644 example.toml -t $out/share/doc/rho
    runHook postInstall
  '';

  # The executable is Bun with rho appended to it: stripping or patching the ELF would cut that payload off.
  dontStrip = true;
  dontPatchELF = true;

  meta = {
    description = "A personal general-purpose agent harness built with pi";
    homepage = "https://github.com/ailelix/rho";
    license = lib.licenses.mit;
    mainProgram = "rho";
    platforms = [ "x86_64-linux" "aarch64-linux" ];
  };
}
