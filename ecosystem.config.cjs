module.exports = {
  apps: [
    {
      name: "VA_AccountIntel",
      script: "dist/server.cjs",
      cwd: "C:\\Users\\IHP\\Desktop\\aiaccountintelligence",
      instances: 1,
      autorestart: true,
      env: {
        NODE_ENV: "production",
        PORT: 5010,
        HOST: "127.0.0.1",
      },
    },
  ],
};
