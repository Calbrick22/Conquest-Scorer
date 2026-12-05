/* Local test server: serves the app and the league API on one port.
   DATABASE_URL=postgres://user:pass@localhost/league node scripts/dev-server.js [port] */
const http = require("http"), fs = require("fs"), path = require("path");
const api = require("../api/league.js"), sync = require("../api/sync.js");
const root = path.join(__dirname, ".."), port = +process.argv[2] || 8790;
const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png" };
http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/api/league") return api(req, res);
  if (url.pathname === "/api/sync") return sync(req, res);
  let file = path.normalize(path.join(root, decodeURIComponent(url.pathname)));
  if (!file.startsWith(root)) { res.statusCode = 403; return res.end(); }
  if (file.endsWith(path.sep)) file = path.join(file, "index.html");
  fs.readFile(file, (err, data) => {
    if (err) { res.statusCode = 404; return res.end("Not found"); }
    res.setHeader("Content-Type", types[path.extname(file)] || "application/octet-stream");
    res.end(data);
  });
}).listen(port, () => console.log(`http://localhost:${port}/`));
