#!/bin/bash
# Tries Koshi webPrint's Linux program against a real CUPS, with printers that write files.
#
# Run from the repository, after `bun run package linux`, with Docker:
#   docker build -t koshi-webprint-linux-test test/linux
#   docker run --rm -v "$PWD/dist:/dist:ro" -v "$PWD/test/linux/test.sh:/test.sh:ro" koshi-webprint-linux-test bash /test.sh
# It prints PASS or FAIL for each check, then how many passed.
set -u
pass=0; fail=0
ok() { echo "PASS $1"; pass=$((pass+1)); }
bad() { echo "FAIL $1"; fail=$((fail+1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

tar -xzf /dist/koshi-webprint-linux-x64.tar.gz -C /opt
KW=/opt/koshi-webprint/koshi-webprint
check "the archive keeps the program runnable" "[ -x $KW ]"

cupsd; sleep 1
mkdir -p /out && chmod 777 /out
# Queues with no driver, as label and receipt printers often are, on stand-in network printers:
# CUPS writes nothing to a file: device when no filter runs.
socat -u TCP-LISTEN:9100,reuseaddr,fork OPEN:/out/labels.bin,creat,append &
socat -u TCP-LISTEN:9101,reuseaddr,fork OPEN:/out/receipts.bin,creat,append &
lpadmin -p labels -E -v socket://127.0.0.1:9100 2>/dev/null
lpadmin -p receipts -E -v socket://127.0.0.1:9101 2>/dev/null
lpadmin -p office -E -v file:///out/office.out -m drv:///sample.drv/generic.ppd 2>/dev/null || lpadmin -p office -E -v file:///out/office.out
lpadmin -d office
wait_file() { for i in $(seq 1 50); do [ -s "$1" ] && sleep 0.5 && return 0; sleep 0.2; done; return 1; }
fresh() { rm -f /out/*; }

echo "--- printers"; $KW printers
check "lists CUPS's printers, the default marked" "$KW printers | grep -q '^\* office' && $KW printers | grep -q 'labels'"

echo "--- status"; $KW status --printer office; 
check "says a printer is ready" "$KW status --printer office | grep -q 'office is ready'"
check "says a missing printer is not there" "! $KW status --printer nosuch >/tmp/s.txt; grep -q 'is not on this computer' /tmp/s.txt"
cupsdisable office
check "says a stopped printer is paused" "! $KW status --printer office >/tmp/s.txt; cat /tmp/s.txt; grep -q 'paused' /tmp/s.txt"
cupsenable office

fresh; printf '^XA^FO20,20^FDHello^FS^XZ\r\n' > /tmp/a.zpl
$KW print /tmp/a.zpl --printer labels
check "label commands arrive exactly" "wait_file /out/labels.bin && cmp /tmp/a.zpl /out/labels.bin"

fresh; cat > /tmp/page.html <<'HTML'
<!doctype html><title>t</title><h1>Hello from Linux</h1><p>A web page printed by Koshi webPrint.</p>
HTML
$KW print /tmp/page.html --printer labels
check "a web page is laid out as a PDF by Chromium" "wait_file /out/labels.bin && head -c 5 /out/labels.bin | grep -q '%PDF-'"
cp /out/labels.bin /tmp/doc.pdf

fresh; $KW print /tmp/doc.pdf --printer office
check "a PDF prints through a driver (PostScript out)" "wait_file /out/office.out && head -c 2 /out/office.out | grep -q '%!'"

echo "--- the agent"
$KW setup --config /tmp/kw.json --site http://localhost:5173 --printer receipts --escpos --drawer 2 --label-printer labels --label-language zpl --page-printer office --port 17891
$KW run --config /tmp/kw.json >/tmp/agent.log 2>&1 &
sleep 1
O='-H Origin:http://localhost:5173'
curl -s $O http://127.0.0.1:17891/status > /tmp/status.json; cat /tmp/status.json; echo
check "status names the printers as cups" "grep -q '\"kind\":\"cups\",\"name\":\"receipts\",\"escpos\":true,\"drawer\":true' /tmp/status.json"
fresh; curl -s $O -H 'Content-Type: application/json' -d '{"title":"Receipt 1","lines":[{"kind":"text","text":"Hello"},{"kind":"pair","left":"Tea","right":"20.00"}]}' http://127.0.0.1:17891/print; echo
check "a receipt goes to the ESC/POS printer as ESC/POS" "wait_file /out/receipts.bin && head -c 2 /out/receipts.bin | od -An -tx1 | grep -q '1b 40' && grep -q 'Tea' /out/receipts.bin"
fresh; curl -s $O -X POST http://127.0.0.1:17891/drawer; echo
check "the drawer pulse arrives" "wait_file /out/receipts.bin && [ \"\$(od -An -tx1 /out/receipts.bin | tr -d ' \n')\" = '1b700019fa' ]"
fresh; curl -s $O -H 'Content-Type: application/json' -d "{\"title\":\"Label\",\"raw\":{\"language\":\"zpl\",\"text\":\"^XA^FDx^FS^XZ\"},\"copies\":2}" http://127.0.0.1:17891/print; echo
check "raw ZPL from an app arrives, twice" "wait_file /out/labels.bin && [ \"\$(cat /out/labels.bin)\" = '^XA^FDx^FS^XZ^XA^FDx^FS^XZ' ]"
fresh; curl -s $O -H 'Content-Type: application/json' -d "{\"title\":\"Doc\",\"document\":{\"type\":\"html\",\"html\":\"<h1>Invoice</h1>\"},\"page\":{\"size\":\"A5\",\"duplex\":\"long-edge\",\"color\":\"mono\"}}" http://127.0.0.1:17891/print; echo
check "a web page from an app prints on the page printer" "wait_file /out/office.out && head -c 2 /out/office.out | grep -q '%!'"
curl -s $O 'http://127.0.0.1:17891/printer-status?for=labels'; echo
check "printer status answers for a CUPS printer" "curl -s $O 'http://127.0.0.1:17891/printer-status?for=labels' | grep -q '\"ready\":true'"
check "the printer list answers" "curl -s $O http://127.0.0.1:17891/printers | grep -q '\"name\":\"office\",\"default\":true'"
fresh; $KW test --config /tmp/kw.json
check "a test page prints on the receipt printer" "wait_file /out/receipts.bin && grep -q 'TEST PAGE' /out/receipts.bin"
kill %1 2>/dev/null; sleep 0.5

echo "--- receipts on a page printer, drawn as a PDF"
fresh; $KW setup --config /tmp/kw2.json --printer office --port 17892 >/dev/null
$KW test --config /tmp/kw2.json
check "a receipt prints through a driver when the printer takes no ESC/POS" "wait_file /out/office.out && head -c 2 /out/office.out | grep -q '%!'"

echo "--- install"
export HOME=/root
$KW install --site http://localhost:5173 --printer receipts --escpos --port 17893
check "the program is installed" "[ -x /root/.local/share/koshi-webprint/koshi-webprint ]"
cat /root/.config/autostart/koshi-webprint.desktop
check "it starts at sign-in" "grep -qx 'Exec=/root/.local/share/koshi-webprint/koshi-webprint run' /root/.config/autostart/koshi-webprint.desktop"
check "it is in the applications menu" "grep -q 'settings' /root/.local/share/applications/koshi-webprint.desktop && [ -s /root/.local/share/koshi-webprint/koshi-webprint.png ]"
check "its setup is kept" "grep -q 17893 /root/.config/koshi-webprint/koshi-webprint.json"
check "it is running" "curl -s -o /dev/null -D - http://127.0.0.1:17893/ | grep -qi 'x-koshi-webprint'"
$KW install --port 17893 >/dev/null
check "installing again replaces the running one" "curl -s -o /dev/null -D - http://127.0.0.1:17893/ | grep -qi 'x-koshi-webprint'"
/root/.local/share/koshi-webprint/koshi-webprint uninstall --quiet
sleep 1
check "uninstall stops it" "! curl -s -o /dev/null http://127.0.0.1:17893/"
check "uninstall takes it all away" "[ ! -e /root/.local/share/koshi-webprint ] && [ ! -e /root/.config/autostart/koshi-webprint.desktop ] && [ ! -e /root/.local/share/applications/koshi-webprint.desktop ] && [ ! -e /root/.config/koshi-webprint ]"

echo "=== $pass passed, $fail failed"
[ $fail -eq 0 ]
