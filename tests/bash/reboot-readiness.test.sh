#!/bin/bash
# T-1281: reboot-readiness.sh checks its default units, judges an instance unit through its parent
# and counts only running containers without --rm. systemctl and docker are stubs.
# shellcheck disable=SC2319  # ok() deliberately reports the result of the preceding test
set -u
S="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ops/reboot-readiness.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
# units: "<unit> <state>" per line; asked: every unit the script asks about
cat > "$T/bin/systemctl" <<'STUB'
#!/bin/bash
[ "$1" = is-enabled ] || exit 64
echo "$2" >> "$RR_T/asked"
st=$(awk -v u="$2" '$1 == u { print $2 }' "$RR_T/units")
echo "${st:-not-found}"
[ -n "$st" ] && [ "$st" != disabled ]
STUB
# containers: "<name> <running> <autoremove> <policy>" per line; inspect fills the asked template
cat > "$T/bin/docker" <<'STUB'
#!/bin/bash
[ -z "${RR_DOCKER_FAIL:-}" ] || exit 1
case "$1" in
  ps) awk '{ print $1 }' "$RR_T/containers" ;;
  inspect)
    fmt="$3"
    read -r _ running autoremove pol < <(awk -v n="$4" '$1 == n' "$RR_T/containers")
    fmt="${fmt//'{{.State.Running}}'/$running}"
    fmt="${fmt//'{{.HostConfig.AutoRemove}}'/$autoremove}"
    echo "${fmt//'{{.HostConfig.RestartPolicy.Name}}'/$pol}" ;;
  *) exit 64 ;;
esac
STUB
# the size of the host /tmp is not under test and du over it can take minutes
printf '#!/bin/sh\necho "0\t/tmp"\n' > "$T/bin/du"
chmod +x "$T/bin/systemctl" "$T/bin/docker" "$T/bin/du"
export PATH="$T/bin:$PATH" RR_T="$T" RR_SKIP_PS=1
unset RR_UNITS RR_SKIP_DOCKER RR_DOCKER_FAIL
fail=0
ok() {
  if [ "$2" = 0 ]; then echo "ok $1"; return; fi
  echo "FAIL $1"; fail=1
  printf '  asked units: %s\n  --list: %s\n  report:\n%s\n' "$(tr '\n' ' ' < "$T/asked")" "$LIST" "$FULL"
}
bad_rc=0
# run: sets LIST (--list output) and FULL (full report), records any non-zero exit
run() {
  : > "$T/asked"
  LIST=$(bash "$S" --list) || bad_rc=1
  FULL=$(bash "$S") || bad_rc=1
}
: > "$T/containers"

printf 'docker enabled\ncron enabled\n' > "$T/units"
run
[ "$(sort -u "$T/asked")" = "$(printf 'cron\ndocker')" ]; ok "R1 default units are docker and cron only" $?

printf 'docker enabled\ncron enabled\npostgresql@14-main enabled-runtime\npostgresql enabled\n' > "$T/units"
RR_UNITS="docker cron postgresql@14-main" run
[ -z "$LIST" ] && grep -q 'started by postgresql' <<< "$FULL"; ok "R2 instance unit ready through its enabled parent" $?

printf 'docker enabled\ncron enabled\npostgresql@14-main enabled-runtime\npostgresql disabled\n' > "$T/units"
RR_UNITS="docker cron postgresql@14-main" run
[ "$LIST" = "unit postgresql@14-main is 'enabled-runtime' and postgresql is 'disabled'" ]; ok "R3 disabled parent is one item" $?

printf 'docker disabled\ncron enabled\n' > "$T/units"
run
grep -qF "unit docker is 'disabled'" <<< "$LIST"; ok "R4 disabled unit is listed" $?

printf 'foo enabled-runtime\n' > "$T/units"
RR_UNITS=foo run
grep -qF "unit foo is 'enabled-runtime'" <<< "$LIST"; ok "R5 enabled-runtime without @ is listed" $?

printf 'docker enabled\ncron enabled\n' > "$T/units"
cat > "$T/containers" <<'C'
plain true false no
temp true true no
halted false false no
kept true false always
C
run
[ "$LIST" = "container plain restart policy 'no'" ] \
  && [ "$(grep '^temporary' <<< "$FULL")" = "temporary  container temp (--rm)" ] \
  && [ "$(grep '^stopped' <<< "$FULL")" = "stopped    container halted (not running now)" ]
ok "R6 only a running container without --rm is judged" $?

RR_DOCKER_FAIL=1 run
[ "$bad_rc" = 0 ]; ok "R7 exit status 0 in every case, also with a failing docker" $?

# verbs of systemctl and docker in the code (left out: comments, the default unit list, the docker
# presence test and its message)
verbs=$(grep -v -e '^[[:space:]]*#' -e 'say "docker not available"' "$S" | sed -e 's/command -v docker//' -e 's/RR_UNITS:-[^}]*}//' \
  | grep -oE '(systemctl|docker)[[:space:]]+[^[:space:]]+' | awk '{ print $2 }' \
  | grep -vxE 'is-enabled|ps|inspect')
echo "R8 unexpected verbs: ${verbs:-none}; foreign names: $(grep -ciE 'aipush|mip-worker|postgresql' "$S") line(s)"
[ -z "$verbs" ] && ! grep -qiE 'aipush|mip-worker|postgresql' "$S"; ok "R8 no foreign names, read-only verbs only" $?
exit $fail
