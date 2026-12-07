module.exports = {
  apps: [
    {
      name: "claude-guardian-bot",
      script: "/opt/claude-guardian/discord-bot.js",
      cwd: "/opt/claude-guardian",
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      env: {
        NODE_ENV: "production",
      },
    },
    {
      name: "claude-guardian-monitor",
      script: "/opt/claude-guardian/guardian-monitor.sh",
      interpreter: "bash",
      cwd: "/opt/claude-guardian",
      instances: 1,
      autorestart: false,
      cron_restart: "*/5 * * * *",
    },
  ],
};
