# Ever After Roll

A mobile-friendly wedding camera with a shared album and guest book. The host creates one wedding and invites guests with a link or printable QR code.

## Run locally

From this project folder, use Python 3.10 or newer:

```sh
python3 app.py
```

Open [the wedding app](http://127.0.0.1:4173/) and select **Set up your wedding**. Enter your details and save the host recovery code. Use a private browser window to try joining as a guest while your regular browser is signed in as host. If the port is busy, run `python3 app.py --port 4174` and open port 4174.

The server uses Python's standard library and stores the wedding, messages, and photos in `.local-data/wedding.sqlite3`. If there is data from the prior local app in `.local-data/wedding.json`, the first launch imports it and its photos into SQLite. The original files are kept.

## Host on your own Linux server

For a personal wedding, [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel) provides a public HTTPS address on the free Personal plan. Guests can use a regular browser. The app and its SQLite database stay on your server, and Funnel uses an outbound connection so you can leave your router’s inbound ports closed.

1. Copy the `ever-after-roll` folder to the Linux server. In this guide it lives at `~/ever-after-roll`. Keep its `.local-data` directory with it if you want to use a wedding you already set up. Stop the original app before copying its SQLite data.
2. [Install Tailscale for your Linux distribution](https://tailscale.com/docs/install/linux). Run `sudo tailscale up` and complete sign-in. On a server without an existing Funnel route on HTTPS port 443, run `sudo tailscale funnel --bg 4173`. Follow any first-time enablement prompts and note the `https://…ts.net` address printed by `tailscale funnel status`.
3. On the server, set the public origin to that exact HTTPS address and start the app. For a new wedding, the command generates a setup code and displays it once in your terminal. Keep it private.

   ```sh
   cd ~/ever-after-roll
   python3 -m venv .venv
   .venv/bin/python -m pip install -r requirements.txt
   export WEDDING_PUBLIC_ORIGIN='https://your-server.your-tailnet.ts.net'
   export WEDDING_SETUP_CODE=$(.venv/bin/python -c 'import secrets; print(secrets.token_urlsafe(32))')
   printf 'Host setup code: %s\n' "$WEDDING_SETUP_CODE"
   .venv/bin/python -m gunicorn --bind 127.0.0.1:4173 --workers 1 --threads 4 'app:create_app()'
   ```

4. Open the public HTTPS address and select **Set up your wedding**. Enter the setup code and save the recovery code. If you copied an existing wedding, select **Host access** and use its original recovery code instead. Generate your guest QR code from the public address and test it with mobile data, including a sample upload and download.

### Keep it running after logout or reboot

On a systemd-based server, stop the foreground Gunicorn process after testing. Save your public origin and setup code as `WEDDING_PUBLIC_ORIGIN=…` and `WEDDING_SETUP_CODE=…` in `~/.config/ever-after-roll.env` and restrict the file to your user with `chmod 600 ~/.config/ever-after-roll.env`. Create `~/.config/systemd/user/ever-after-roll.service` with these contents, adjusting the project directory if needed:

```ini
[Unit]
Description=Ever After Roll wedding app

[Service]
WorkingDirectory=%h/ever-after-roll
EnvironmentFile=%h/.config/ever-after-roll.env
ExecStart=%h/ever-after-roll/.venv/bin/python -m gunicorn --bind 127.0.0.1:4173 --workers 1 --threads 4 app:create_app()
Restart=on-failure

[Install]
WantedBy=default.target
```

Run `sudo loginctl enable-linger "$USER"`, then `systemctl --user daemon-reload` and `systemctl --user enable --now ever-after-roll.service`. The Funnel configured with `--bg` resumes when Tailscale restarts, and systemd starts the app separately. Check `systemctl --user status ever-after-roll.service` and `tailscale funnel status`, then repeat the mobile data test.

Funnel has bandwidth limits. If you expect heavy traffic and your ISP provides a publicly reachable connection, you can use [Duck DNS](https://www.duckdns.org/why.jsp) and [Caddy](https://caddyserver.com/docs/quick-starts/https) instead. Point the DNS name to your public IP, forward TCP 80 and 443 to Caddy, and reverse proxy the hostname to `127.0.0.1:4173`. Set `WEDDING_PUBLIC_ORIGIN` to the resulting HTTPS URL.

## Host on Render

1. Push the contents of this project folder to a private GitHub repository with `render.yaml` at its root. Keep your local wedding database out of Git.
2. In the [Render Dashboard](https://dashboard.render.com/), choose **New → Blueprint** and connect the repository. Review the paid web service and 5 GB persistent disk, then apply the Blueprint.
3. Open the service’s `onrender.com` URL. In the service’s **Environment** tab, reveal `WEDDING_SETUP_CODE` and enter it under **Set up your wedding**. Save the recovery code the app gives you for future host access.
4. Use **Invite guests** to get the link or printable QR code. Try the link on a phone using mobile data before printing it. Guests can join without an account. The album and contributions require the invitation.

The Blueprint stores SQLite and photos on `/var/data`, which survives restarts and deploys. For a custom domain, also set `WEDDING_PUBLIC_ORIGIN` to its full HTTPS origin. On another Python host, install `requirements.txt`, serve `app:create_app()` with Gunicorn behind HTTPS, and set `WEDDING_DATA_DIR`, `WEDDING_PUBLIC_ORIGIN`, and a high-entropy `WEDDING_SETUP_CODE` in the server environment.

Each guest browser has its own shot allowance. The app resizes uploads to at most 2,048 pixels on the longest side. After the roll closes and photos are revealed, the album offers a slideshow and a video download in supported browsers.

Cover image from [Unsplash](https://images.unsplash.com/photo-1519741497674-611481863552). The bundled QR encoder is [qrcode-generator](https://www.npmjs.com/package/qrcode-generator) by Kazuhiko Arase, under the MIT license.
