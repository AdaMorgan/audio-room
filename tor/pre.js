const WebSocket = Module["TorSocket"];
// A tab cannot listen on a port, but it is enough that tor believes it does: Module.enter(port, socket) hands it an "incoming connection".
Module["preRun"] = [() => {
  const listeners = new Map(), ops = SOCKFS.websocket_sock_ops, accept = ops.accept; let lastPort = 20000;
  ops.listen = (sock) => {
    if (sock.server) throw new FS.ErrnoError(138);
    listeners.set(sock.sport, sock); sock.server = { close() { listeners.delete(sock.sport); } };
  };
  // When nobody is waiting, tor understands only the answer "try again later"; any other one means to it that the port is broken.
  ops.accept = (sock) => { if (!sock.pending.length) throw new FS.ErrnoError(6); return accept(sock); };
  Module["enter"] = (port, socket) => {
    const listener = listeners.get(port); if (!listener) throw new Error("tor does not listen on port " + port);
    socket._socket = { remoteAddress: "127.0.0.1", remotePort: (lastPort = lastPort < 60000 ? lastPort + 1 : 20001) };
    const sock = SOCKFS.createSocket(2, 1, 0), peer = ops.createPeer(sock, socket);
    sock.saddr = "127.0.0.1"; sock.sport = port; sock.daddr = peer.addr; sock.dport = peer.port;
    listener.pending.push(sock); SOCKFS.emit("connection", listener.stream.fd);
  };
}];
