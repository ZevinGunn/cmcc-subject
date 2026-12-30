const { startProxy } = require("./proxy");

startProxy({ port: 3000, homepage: "/arpu.html", healthCheck: true });
