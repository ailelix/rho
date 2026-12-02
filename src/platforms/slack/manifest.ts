/** Builds the Slack app manifest JSON for Socket Mode, App Home messages, `/rho`, interactivity, and bot scopes/events. */
export function slackManifest(name = "rho") {
  return {
    display_information: {
      name,
    },
    features: {
      app_home: {
        home_tab_enabled: false,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      bot_user: {
        display_name: name,
        always_online: true,
      },
      slash_commands: [
        {
          command: "/rho",
          description: "Run a rho command",
          usage_hint: "<command> [args]",
          should_escape: false,
        },
      ],
    },
    oauth_config: {
      scopes: {
        bot: [
          "chat:write",
          "im:history",
          "im:read",
          "im:write",
          "channels:history",
          "channels:read",
          "groups:history",
          "groups:read",
          "app_mentions:read",
          "files:read",
          "files:write",
          "reactions:write",
          "commands",
          "users:read",
        ],
      },
    },
    settings: {
      event_subscriptions: {
        bot_events: [
          "message.im",
          "app_mention",
          "message.channels",
          "message.groups",
        ],
      },
      interactivity: {
        is_enabled: true,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}

export function slackManifestJson(name = "rho"): string {
  return JSON.stringify(slackManifest(name), null, 2);
}
