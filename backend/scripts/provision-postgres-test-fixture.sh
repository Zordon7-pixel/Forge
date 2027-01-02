#!/bin/bash
# Invoked only after the JS hosted-image checks. Never run directly on a local host.
set -euo pipefail
[[ "${CI:-}" = true && "${GITHUB_ACTIONS:-}" = true && "${RUNNER_ENVIRONMENT:-}" = github-hosted ]]
[[ "$(uname -s)" = Linux && "$(uname -m)" = x86_64 ]]
test -f /imagegeneration/imagedata.json
[[ "$(stat -c %u /imagegeneration/imagedata.json)" = 0 ]]
stage=$1
codename=$2
case "$codename" in jammy|noble|resolute) ;; *) exit 1 ;; esac
[[ "$stage" = /* && -d "$stage" ]]
# Runner images already have postgresql-common. Refuse unfamiliar system layout.
test -f /etc/postgresql-common/createcluster.conf
# Never repair/reinstall a version with existing configured clusters.
if [[ -d /etc/postgresql/17 ]]; then
  [[ -z "$(find /etc/postgresql/17 -mindepth 1 -maxdepth 1 -print -quit)" ]]
fi
test ! -e /usr/sbin/policy-rc.d
test ! -L /usr/sbin/policy-rc.d
config_saved=false
policy_owned=false
restore() {
  result=$?
  if [[ "$config_saved" = true ]]; then sudo -n cp -p "$stage/createcluster.original" /etc/postgresql-common/createcluster.conf; fi
  if [[ "$policy_owned" = true ]]; then sudo -n rm -- /usr/sbin/policy-rc.d; fi
  # apt writes root-owned lists: return only this private tree to its creator.
  sudo -n chown -R "$(id -u):$(id -g)" "$stage"
  exit "$result"
}
trap restore EXIT
mkdir "$stage/sources" "$stage/lists" "$stage/lists/partial"
# Use the runner's Ubuntu sources plus an isolated signed PGDG source. No repo edits.
for source in /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
  [[ -f "$source" ]] || continue
  if ! grep -q apt.postgresql.org "$source"; then cp "$source" "$stage/sources/"; fi
done
if [[ -f /etc/apt/sources.list ]]; then
  if grep -q apt.postgresql.org /etc/apt/sources.list; then exit 1; fi
  cp /etc/apt/sources.list "$stage/ubuntu.list"
else
  touch "$stage/ubuntu.list"
fi
curl --fail --show-error --silent --location https://www.postgresql.org/media/keys/ACCC4CF8.asc -o "$stage/pgdg.asc"
printf 'deb [signed-by=%s] https://apt.postgresql.org/pub/repos/apt %s-pgdg main\n' "$stage/pgdg.asc" "$codename" > "$stage/sources/pgdg.list"
apt_options=(-o "Dir::Etc::sourcelist=$stage/ubuntu.list" -o "Dir::Etc::sourceparts=$stage/sources" -o "Dir::State::lists=$stage/lists" -o APT::Sandbox::User=root)
sudo -n apt-get "${apt_options[@]}" update
# Refuse unavailable packages instead of selecting an unversioned/newer server.
packages=()
for package in postgresql-17 postgresql-client-17; do
  version=$(sudo -n apt-cache "${apt_options[@]}" policy "$package" | awk '/Candidate:/ {print $2}')
  [[ "$version" =~ ^17\.[0-9]+.*pgdg ]]
  packages+=("$package=$version")
done
# Suppress all maintainer-script service starts and main-cluster creation BEFORE install.
# Restore the existing configuration and remove only our policy file on every exit.
cp -p /etc/postgresql-common/createcluster.conf "$stage/createcluster.original"
config_saved=true
printf '#!/bin/sh\nexit 101\n' > "$stage/policy-rc.d"
sudo -n install -m 755 "$stage/policy-rc.d" /usr/sbin/policy-rc.d
policy_owned=true
{ cat "$stage/createcluster.original"; printf '\ncreate_main_cluster = false\n'; } > "$stage/createcluster.disabled"
sudo -n cp "$stage/createcluster.disabled" /etc/postgresql-common/createcluster.conf
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get "${apt_options[@]}" install --yes --no-install-recommends "${packages[@]}"
