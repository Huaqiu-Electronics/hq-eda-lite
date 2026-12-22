# dsh-hqpcb-lite

- Run commands at the workspace root with pnpm. The only plugin package lives in apps/dsh-hqpcb-lite.
- Keep the engine and viewer assets in the app. Avoid paths to sibling checkouts and prebuilt external runtime directories.
- Keep DSH service and client registration in src. Preserve the client script format and the engine CommonJS boundary.
- Run pnpm check and pnpm pack:plugin after source or packaging changes.
- Keep generated lib, runtime, dist and private engineering samples outside source control.
