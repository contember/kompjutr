# Stand-in for BusyBox's testsuite/testing.sh, written for the conformance job
# from its documented interface: `testing NAME COMMAND EXPECTED INFILE STDIN`.
# It runs each case on the host and, when RECORD=1, records it for kompjutr:
# the command, stdin, expected stdout, the variables the command references,
# and a content-addressed snapshot of the working directory.
#
# Environment: OUT (results directory), HOSTKIND (busybox|gnu), RECORD (0|1),
# CASE_PREFIX (the applet whose .tests file is running).

ECHO=echo
SKIP=
FAILCOUNT=0
CASE_N=0
export ECHO SKIP FAILCOUNT

# Every case runs, so case ids stay stable whatever the host BusyBox was built with.
optional() { SKIP=; }

if [ "$HOSTKIND" = gnu ]; then
  busybox() { "$@"; }
fi

snapshot() {
  /usr/bin/find . -mindepth 1 ! -name expected ! -name actual \
    \( -type d -o -type l -o \( -type f -size -512k \) \) -printf '%y\t%P\t%l\t%m\n' > "$1/manifest"
  /usr/bin/find . -type f -size -512k ! -name expected ! -name actual -print0 \
    | /usr/bin/xargs -0 -r /usr/bin/sha1sum > "$1/hashes"
  while read -r hash path; do
    [ -f "$OUT/blobs/$hash" ] || /usr/bin/cp "$path" "$OUT/blobs/$hash"
  done < "$1/hashes"
}

testing() {
  CASE_N=$((CASE_N + 1))
  id="$CASE_PREFIX.$CASE_N"
  $ECHO -ne "$3" > expected
  $ECHO -ne "$4" > input
  if [ "$RECORD" = 1 ]; then
    dir="$OUT/cases/$id"
    /usr/bin/mkdir -p "$dir/env"
    printf '%s' "$2" > "$dir/cmd"
    printf '%s' "$PWD" > "$dir/cwd"
    /usr/bin/cp expected "$dir/expected"
    $ECHO -ne "$5" > "$dir/stdin"
    snapshot "$dir"
    for name in $(printf '%s' "$2" | /usr/bin/grep -o '\$[{]\{0,1\}[A-Za-z_][A-Za-z0-9_]*' | /usr/bin/tr -d '${' | /usr/bin/sort -u); do
      eval "isset=\${$name+x}"
      [ -n "$isset" ] && eval "printf '%s' \"\$$name\"" > "$dir/env/$name"
    done
  fi
  $ECHO -ne "$5" | ( eval "$2" ) > actual 2>/dev/null
  if /usr/bin/cmp -s expected actual; then result=PASS; else result=FAIL; fi
  printf '%s\t%s\n' "$id" "$result" >> "$OUT/host-$HOSTKIND.tsv"
  /usr/bin/rm -f input expected actual
  return 0
}
