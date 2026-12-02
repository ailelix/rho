// Runs in its own thread, which main.ts's preamble does not reach: patch the wasm read here before photon loads.
import "./photon-wasm.ts";
import "../../node_modules/@earendil-works/pi-coding-agent/dist/utils/image-resize-worker.js";
