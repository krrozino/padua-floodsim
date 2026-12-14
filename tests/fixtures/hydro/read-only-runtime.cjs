const net = require("node:net");

if (!process.permission || process.permission.has("fs.write", process.cwd())) {
  throw new Error("Run this fixture with Node permissions and filesystem writes disabled.");
}

// Accepted HTTP connections never call Socket.connect in the server process.
net.Socket.prototype.connect = function () {
  process.stderr.write("Unexpected outgoing connection from the Rio Agora test server.\n");
  process.exit(1);
};