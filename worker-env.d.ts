// `cf workers types` infers Env from the mode-switching cloudflare.config.ts, which
// only keeps bindings both Workers share. The runtime package is the hub's code, so
// its global Env carries the hub bindings.
type NotificationHubEnv = import("cf/config").InferEnv<typeof import("./cloudflare.config.ts").hub.worker>;
declare namespace Cloudflare {
  interface Env extends NotificationHubEnv {}
}
