module.exports = {
  apps: [
    {
      name: "claude-guardian-bot",
      script: `${__dirname}/discord-bot.js`,
      cwd: __dirname,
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
      script: `${__dirname}/guardian-monitor.sh`,
      interpreter: "bash",
      cwd: __dirname,
      instances: 1,
      autorestart: false,
      cron_restart: "*/5 * * * *",
    },
    {
      name: "claude-guardian-fast-probe",
      script: `${__dirname}/fast-critical-probe.sh`,
      interpreter: "bash",
      cwd: __dirname,
      instances: 1,
      autorestart: false,
      cron_restart: "* * * * *",
    },
  ],
};
