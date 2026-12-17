using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  services = [
    (name = "site", worker = (
      compatibilityDate = "2026-07-01",
      modules = [(name = "site.mjs", esModule = embed "site.mjs")],
      durableObjectNamespaces = [(className = "Probe", uniqueKey = "mobility", enableSql = true)],
      durableObjectStorage = (localDisk = "state"),
      bindings = [
        (name = "PROBES", durableObjectNamespace = (className = "Probe")),
        (name = "ROLE", text = "self"),
        (name = "KEY", text = "__KEY__")
      ]
    )),
    (name = "state", disk = (path = "state", writable = true))
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "site")]
);
