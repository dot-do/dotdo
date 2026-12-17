using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  services = [
    (name = "probe", worker = (
      compatibilityDate = "2026-07-01",
      modules = [(name = "restore.mjs", esModule = embed "restore.mjs")],
      durableObjectNamespaces = [(className = "Probe", uniqueKey = "restore-test", enableSql = true)],
      durableObjectStorage = (localDisk = "state"),
      bindings = [(name = "PROBES", durableObjectNamespace = (className = "Probe"))]
    )),
    (name = "state", disk = (path = "state", writable = true))
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "probe")]
);
