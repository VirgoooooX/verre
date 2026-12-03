# Remote access

The computer running Verre hosts every agent session. Open **Settings → Remote access** on the host and pick a connection method. Paired browsers can browse threads, send or steer prompts, answer approval requests, and view read-only diffs and files inside known project folders.

Host-only actions (adding or removing projects, changing settings, running agent sign-in, opening external apps, voice model setup, and managing pairings) stay restricted to the computer running Verre. See [SECURITY.md](../SECURITY.md) for the full boundary list.

## Basics

- **Host sign-in:** if an agent asks for sign-in, complete it on the host and click **Check now** in the remote browser.
- **Persistent vs. one-tab pairing:** leave **Remember this browser** checked to reconnect from new tabs, or uncheck it on a shared device to keep the session in the current tab only. Give each device its own pairing so you can revoke one without affecting others.
- **Disconnect resilience:** drafts, file mentions, and pending send receipts stay intact across page reloads; images remain in the current page. If a send cannot be confirmed after a host restart or drop, Verre avoids duplicate sends and offers **Send anyway**.
- **Background host:** in the desktop app, under **Settings → General**, enable **Keep running when the window closes** so closing the window keeps the core online for paired devices, and **Start at sign-in** to have Verre waiting in the tray after the computer starts. Use **Quit** in the tray or menu bar to shut down.

## Direct LAN access

In **Settings → Remote access**, turn on **Direct LAN access**, then select **Pair a device**. Open the displayed pairing link on a phone connected to the same network. Verre selects the private IPv4 address used by the host's default route and remembers it across restarts. If the address changes, enable the switch again to detect the new address. To keep the port stable, set the existing `port` setting in the Verre config.

Allow the chosen TCP port only from your trusted LAN subnet and only for the Verre executable in the host firewall. Direct LAN access uses unencrypted HTTP and one-time pairing. In the Android app, leave **Remember this device** enabled to reconnect to the same host after restarting. A regular HTTP browser tab keeps its session until the tab closes. Turning the switch off closes the listener and disconnects paired clients.

## Tailscale Serve

Tailscale puts your devices on a private network (a *tailnet*) that works across Wi-Fi, mobile data, and NAT without opening router ports. The free personal plan is enough. Settings → Remote access shows these steps until it detects the first two are done, and rechecks when you switch back to Verre.

1. **Both devices on one tailnet.** Install Tailscale from [tailscale.com/download](https://tailscale.com/download) on the computer running Verre and on your phone (App Store or Google Play), and sign in to the same account on both. Keep the phone's Tailscale VPN switched on while you use Verre remotely.
2. **HTTPS certificates.** In the [admin console's DNS page](https://login.tailscale.com/admin/dns), turn on **MagicDNS** (on by default for new tailnets) and, under **HTTPS Certificates**, click **Enable HTTPS**. This is a one-time setting for the tailnet; it publishes your machine names in the public certificate transparency log.
3. **Start and pair.** In Verre, click **Start Tailscale Serve**, then **Pair a device**. On the phone, scan the QR code (or open the copied link, or visit the shown `https://<machine>.<tailnet>.ts.net:8443` address and enter the code). The code works once and expires in 10 minutes.

Verre serves over HTTPS port `8443` and leaves any existing service on that port untouched. Stopping remote access or quitting Verre tears down its Serve entry. Previously paired devices reconnect automatically once Serve is started again.

If pairing times out while the host already enrolled the device, click **Connect** again with the same code and device name to recover the session.

## Your own HTTPS reverse proxy

Point a private DNS name with a trusted TLS certificate at your reverse proxy, and forward HTTP plus WebSocket upgrades (`/api/ws`) to the loopback address shown in Settings. Keep the browser's `Host` header intact and let the proxy set `X-Forwarded-For`.

Minimal Caddy config:

```caddyfile
verre.example.net {
    tls /path/to/fullchain.pem /path/to/key.pem
    reverse_proxy 127.0.0.1:47600
}
```

Enter `https://verre.example.net` under **HTTPS reverse proxy**, click **Start**, and pair your client.

For unattended or headless use:

```sh
verre serve --port 47600 --remote-url https://verre.example.net
```

To keep the desktop app on a fixed loopback port across restarts, set `"port": 47600` in `~/.verre/config.json`. Desktop launches start with the HTTPS proxy setting inactive. Once you click **Start** again with the same URL, already paired devices reconnect.

## Disconnecting devices

- **Stop remote access** closes active remote sessions and invalidates the current pairing code, while keeping paired devices registered.
- **Revoke** deletes a device's session token so it must pair again (a remote browser can also revoke itself).
- By default Verre binds only `127.0.0.1`. The LAN listener uses the private IPv4 address selected when direct access was enabled.
