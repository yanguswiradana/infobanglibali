import { createServer } from "node:http";

const server = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ status: "ok", scope: "m00-foundation" }));
});

const port = Number(process.env.PORT ?? 4100);
server.listen(port, "127.0.0.1");
