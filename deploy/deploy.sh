#!/usr/bin/env bash
# Puts the release build on a Linux server and (re)starts it. Run by `just deploy-server`.
#
#   DEPLOY_HOST    ssh target, e.g. ubuntu@43.156.10.20   (required)
#   DEPLOY_DOMAIN  the site's domain, e.g. play.example.com (required; DNS must point at the server)
#   DEPLOY_DRY_RUN=1  print what would be done and change nothing
#
# Secrets are not handled here: the server reads /etc/beatmint/env, which you write on the
# server yourself. Your local .env is never sent anywhere.
set -euo pipefail

host="${DEPLOY_HOST:-}"
domain="${DEPLOY_DOMAIN:-}"
dry="${DEPLOY_DRY_RUN:-}"
[ -n "$host" ] || { echo "set DEPLOY_HOST (for example ubuntu@43.156.10.20)"; exit 1; }
[[ "$host" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9.:_-]+$ ]] || { echo "DEPLOY_HOST must look like user@host"; exit 1; }
[[ "$domain" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]] || { echo "set DEPLOY_DOMAIN to the site's domain (for example play.example.com)"; exit 1; }
[ -x target/release/beatmint-server ] && [ -f web/dist/index.html ] || { echo "nothing to send: run just build-release first"; exit 1; }

say() { printf '\n== %s\n' "$*"; }
# Runs a command on the server; in a dry run only prints it.
remote() { if [ -n "$dry" ]; then printf '   [server] %s\n' "$*"; else ssh -o BatchMode=yes -o ConnectTimeout=15 "$host" "$@"; fi; }
send() { if [ -n "$dry" ]; then printf '   [copy]   %s\n' "$*"; else rsync -az -e "ssh -o BatchMode=yes" "$@"; fi; }

say "checking the server ($host)"
if [ -z "$dry" ]; then
    remote true || { echo "cannot log in to $host with an ssh key (password logins are not used)"; exit 1; }
    # The binary is built here; it needs a C library on the server at least as new as this one.
    ours="$(ldd --version | head -1 | grep -oE '[0-9]+\.[0-9]+$')"
    theirs="$(remote "ldd --version | head -1 | grep -oE '[0-9]+\.[0-9]+\$'")"
    if [ "$(printf '%s\n%s\n' "$ours" "$theirs" | sort -V | head -1)" != "$ours" ]; then
        echo "the server's glibc ($theirs) is older than this machine's ($ours): the binary would not start."
        echo "use a newer system image on the server (Ubuntu 24.04 or later), or the Dockerfile."
        exit 1
    fi
    [ "$(remote uname -m)" = "$(uname -m)" ] || { echo "the server's CPU type differs from this machine's"; exit 1; }
else
    echo "   (dry run: nothing is sent or changed)"
fi

say "one-time setup (skipped where already done)"
remote "sudo sh -c 'command -v caddy >/dev/null && command -v ffmpeg >/dev/null && command -v rsync >/dev/null || (apt-get update -q && apt-get install -y -q caddy ffmpeg rsync)'"
remote "sudo sh -c 'id beatmint >/dev/null 2>&1 || useradd --system --home-dir /var/lib/beatmint --shell /usr/sbin/nologin beatmint; mkdir -p /opt/beatmint/web /var/lib/beatmint /etc/beatmint; chown beatmint:beatmint /var/lib/beatmint; chown -R \$SUDO_USER /opt/beatmint; chmod 700 /etc/beatmint'"
if [ -z "$dry" ] && ! remote "sudo test -s /etc/beatmint/env"; then
    echo "the server has no /etc/beatmint/env yet. Create it on the server (never paste keys anywhere else):"
    echo "    ssh $host"
    echo "    sudo install -m 600 /dev/null /etc/beatmint/env && sudo nano /etc/beatmint/env"
    echo "with the lines from deploy/server.env.example, then run just deploy-server again."
    exit 1
fi

say "sending the build"
# --delete-after: files of the previous build go once the new ones are in place.
send --delete-after web/dist/ "$host:/opt/beatmint/web/"
send target/release/beatmint-server "$host:/opt/beatmint/beatmint-server.new"
send deploy/beatmint.service deploy/Caddyfile "$host:/opt/beatmint/"

say "installing and restarting"
remote "sudo sh -c 'install -m 644 /opt/beatmint/beatmint.service /etc/systemd/system/beatmint.service && sed \"s/BEATMINT_DOMAIN/$domain/\" /opt/beatmint/Caddyfile > /etc/caddy/Caddyfile && install -m 755 /opt/beatmint/beatmint-server.new /opt/beatmint/beatmint-server && systemctl daemon-reload && systemctl enable -q beatmint caddy && systemctl restart beatmint && systemctl reload caddy'"

say "checking https://$domain"
if [ -n "$dry" ]; then
    echo "   [check]  https://$domain/api/health and /api/config"
    exit 0
fi
for attempt in $(seq 1 30); do
    if health="$(curl -sf --max-time 5 "https://$domain/api/health")"; then
        echo "   $health"
        config="$(curl -sf --max-time 5 "https://$domain/api/config")"
        case "$config" in
            *'"mintBlocked":null'*) echo "   minting is allowed (PUBLIC_BASE_URL is a permanent address)" ;;
            *) echo "   minting is BLOCKED: set PUBLIC_BASE_URL=https://$domain in /etc/beatmint/env, then sudo systemctl restart beatmint" ;;
        esac
        case "$config" in *"https://$domain"*) ;; *) echo "   warning: the server's PUBLIC_BASE_URL is not https://$domain" ;; esac
        echo "deployed: https://$domain   (host screen: https://$domain/#/host)"
        exit 0
    fi
    sleep 2
done
echo "the site did not answer. On the server: sudo journalctl -u beatmint -n 40 ; sudo journalctl -u caddy -n 40"
remote "sudo systemctl --no-pager --lines=15 status beatmint" || true
exit 1
