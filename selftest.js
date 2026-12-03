// Headless self-test harness. Gated behind the USBGUARD_SELFTEST env var and
// invoked from extension.js enable(). It opens the DeviceManager with a mock
// client (no daemon needed) and logs the allocated vs. natural width of every
// device label, so layout/clipping bugs can be measured under a headless
// gnome-shell instead of by eye. Not loaded in normal operation.

import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {DeviceManager} from './deviceManager.js';

// A slice of a real `usbguard list-devices` dump (hashes/parent-hashes kept so
// the hub tree and its indentation are realistic).
const SAMPLE = [
    [22, 'allow id 1d6b:0002 serial "0000:00:0d.0" name "xHCI Host Controller" hash "d3YN7OD60Ggqc9hClW0/al6tlFEshidDnQKzZRRk410=" parent-hash "Y1kBdG1uWQr5CjULQs7uh2F6pHgFb6VDHcWLk83v+tE=" via-port "usb1" with-interface 09:00:00 with-connect-type ""'],
    [23, 'allow id 1d6b:0003 serial "0000:00:0d.0" name "xHCI Host Controller" hash "G+G3Mro8zBWJavFOAQUtoNiOsZSfBCt2XqHfOufYFis=" parent-hash "Y1kBdG1uWQr5CjULQs7uh2F6pHgFb6VDHcWLk83v+tE=" via-port "usb2" with-interface 09:00:00 with-connect-type ""'],
    [24, 'allow id 1d6b:0002 serial "0000:00:14.0" name "xHCI Host Controller" hash "jEP/6WzviqdJ5VSeTUY8PatCNBKeaREvo2OqdplND/o=" parent-hash "rV9bfLq7c2eA4tYjVjwO4bxhm+y6GgZpl9J60L0fBkY=" via-port "usb3" with-interface 09:00:00 with-connect-type ""'],
    [25, 'allow id 1d6b:0003 serial "0000:00:14.0" name "xHCI Host Controller" hash "E8Zs26CP5+JQoiPVmDSuTb4j11VatW+WHlWxiX8+qJc=" parent-hash "rV9bfLq7c2eA4tYjVjwO4bxhm+y6GgZpl9J60L0fBkY=" via-port "usb4" with-interface 09:00:00 with-connect-type ""'],
    [26, 'allow id 06cb:00fc serial "FP0000TEST" name "" hash "sfGBVw9nxzG8EAU26JBfC/F5S7EIJWeBe686CBaXOdk=" parent-hash "jEP/6WzviqdJ5VSeTUY8PatCNBKeaREvo2OqdplND/o=" via-port "3-6" with-interface ff:00:00 with-connect-type "not used"'],
    [27, 'allow id 04f2:b750 serial "01.00.00" name "Integrated Camera" hash "WqO4FmVv4YvRXkymSiDvOg/dTEcNIH7ypJWhkQgEq7I=" parent-hash "jEP/6WzviqdJ5VSeTUY8PatCNBKeaREvo2OqdplND/o=" via-port "3-8" with-interface { 0e:01:01 0e:02:01 fe:01:01 } with-connect-type "not used"'],
    [28, 'allow id 8087:0033 serial "" name "" hash "ciwwGozaSw4maEXfs4NdvETeMt6bnFEK6f4vmCqfud0=" parent-hash "jEP/6WzviqdJ5VSeTUY8PatCNBKeaREvo2OqdplND/o=" via-port "3-10" with-interface { e0:01:01 e0:01:01 } with-connect-type "not used"'],
    [29, 'allow id 1d5c:5801 serial "" name "USB2.0 Hub" hash "GMuejCSqaBMBynh/O5Tkq//WJ/psM/1AGMU49Xc98Zg=" parent-hash "jEP/6WzviqdJ5VSeTUY8PatCNBKeaREvo2OqdplND/o=" via-port "3-3" with-interface { 09:00:01 09:00:02 } with-connect-type "hotplug"'],
    [30, 'allow id 8087:0b40 serial "" name "USB3.0 Hub" hash "DUBZOlz8w3hA6Z3XcyG1XyGcKn/1zRj640NOV9KO1W8=" parent-hash "G+G3Mro8zBWJavFOAQUtoNiOsZSfBCt2XqHfOufYFis=" via-port "2-3" with-interface 09:00:00 with-connect-type "hotplug"'],
    [31, 'allow id 17ef:a444 serial "" name "P40w-20" hash "EW6oxVMq20ucD/eC/JV2ItN6lTNvxD9UTp46tSVfRFw=" parent-hash "GMuejCSqaBMBynh/O5Tkq//WJ/psM/1AGMU49Xc98Zg=" via-port "3-3.2" with-interface { 11:00:00 ff:03:00 } with-connect-type "unknown"'],
    [32, 'allow id 17ef:1043 serial "" name "USB3.2 Hub" hash "+TtoRbf7YGUvadk+qK5a4jtqxGQ0+HFg08plYTZ0v78=" parent-hash "DUBZOlz8w3hA6Z3XcyG1XyGcKn/1zRj640NOV9KO1W8=" via-port "2-3.2" with-interface 09:00:00 with-connect-type "unknown"'],
    [33, 'allow id 17ef:0630 serial "" name "USB2.1 Hub" hash "qx8PLCcZvCJklsZJgzGEdvu8CwgK3GLf54hxL2be3Zk=" parent-hash "GMuejCSqaBMBynh/O5Tkq//WJ/psM/1AGMU49Xc98Zg=" via-port "3-3.3" with-interface { 09:00:01 09:00:02 } with-connect-type "unknown"'],
    [34, 'allow id 0bda:8153 serial "LAN0000TEST" name "USB 10/100/1000 LAN" hash "slITqYNBW04j/btML+W+63QcKUOvMeAHIp4bfoN2rZo=" parent-hash "DUBZOlz8w3hA6Z3XcyG1XyGcKn/1zRj640NOV9KO1W8=" via-port "2-3.4" with-interface { ff:ff:00 02:06:00 0a:00:00 } with-connect-type "unknown"'],
    [35, 'allow id 05ac:0503 serial "WATCH000TEST" name "Apple Watch Magnetic Charging Cable" hash "QPie4oq4RBkZvkISnWbrHubXxRWW29asABxO2lruuno=" parent-hash "qx8PLCcZvCJklsZJgzGEdvu8CwgK3GLf54hxL2be3Zk=" via-port "3-3.3.2" with-interface 03:00:00 with-connect-type "unknown"'],
    [36, 'allow id 17ef:1042 serial "" name "USB3.2 Hub" hash "dLi5Cpi3GGP2hv9jTn3vVLjFAHa8EDAHe4fapV3tP70=" parent-hash "+TtoRbf7YGUvadk+qK5a4jtqxGQ0+HFg08plYTZ0v78=" via-port "2-3.2.1" with-interface 09:00:00 with-connect-type "unknown"'],
    [37, 'allow id 17ef:0610 serial "" name "USB2.1 Hub" hash "3EkEqMjEMXT1/QLYYGptrdUPB0+I11HtjLxZZEVE/Ww=" parent-hash "qx8PLCcZvCJklsZJgzGEdvu8CwgK3GLf54hxL2be3Zk=" via-port "3-3.3.1" with-interface { 09:00:01 09:00:02 } with-connect-type "unknown"'],
    [38, 'allow id 0483:5231 serial "DISP0000TEST" name "87EC-XRGB" hash "YmY9yArqYCcn9cNA00WBMrVmCRMg+riqR2jj495Y7Hg=" parent-hash "qx8PLCcZvCJklsZJgzGEdvu8CwgK3GLf54hxL2be3Zk=" via-port "3-3.3.3" with-interface { 03:01:01 03:00:00 } with-connect-type "unknown"'],
    [39, 'allow id 047f:1200 serial "HS000000TEST" name "Plantronics Calisto 7200" hash "7kFR/SdDUlOkaskQNIgi/EbqPW62SGE0Q00x/aTitbo=" parent-hash "3EkEqMjEMXT1/QLYYGptrdUPB0+I11HtjLxZZEVE/Ww=" via-port "3-3.3.1.1" with-interface { 01:01:00 01:02:00 03:00:00 } with-connect-type "unknown"'],
    [40, 'allow id 3564:fef9 serial "" name "OBSBOT Tiny 2 Lite" hash "0RZ0WiXPZE0MfQgkr62B+yWunldYWzPz0XuRHxPP/Ts=" parent-hash "3EkEqMjEMXT1/QLYYGptrdUPB0+I11HtjLxZZEVE/Ww=" via-port "3-3.3.1.2" with-interface { 0e:01:00 0e:02:00 } with-connect-type "unknown"'],
];

// Minimal stand-in for UsbguardClient — only the members DeviceManager uses.
class MockClient {
    get available() {
        return true;
    }

    connect() {
        return 0;
    }

    disconnect() {}

    listDevices() {
        return Promise.resolve(SAMPLE.map(([id, rule]) => [id, rule]));
    }

    destroy() {}
}

function allWidth(actor) {
    return actor.get_allocation_box().get_width();
}

function collectLabels(actor, out) {
    for (const child of actor.get_children()) {
        if (child instanceof St.Label)
            out.push(child);
        collectLabels(child, out);
    }
}

function report(mgr, tag) {
    log(`SELFTEST ==== ${tag} ====`);
    log(`SELFTEST monitor=${JSON.stringify(Main.layoutManager.primaryMonitor)}`);
    log(`SELFTEST contentW=${allWidth(mgr.contentLayout)} ` +
        `scrollW=${allWidth(mgr._scroll)} listW=${allWidth(mgr._list)}`);

    const labels = [];
    collectLabels(mgr._list, labels);
    let clipped = 0;
    const titleNat = mgr._title.get_preferred_width(-1)[1];
    const titleAlloc = allWidth(mgr._title);
    const titleClipped = titleAlloc + 1 < titleNat;
    if (titleClipped)
        clipped++;
    log(`SELFTEST title clipped=${titleClipped} alloc=${Math.round(titleAlloc)} nat=${Math.round(titleNat)} text="${mgr._title.text}"`);
    for (const l of labels) {
        let kind = 'other';
        if (l.has_style_class_name('usbguard-row-name'))
            kind = 'name';
        else if (l.has_style_class_name('usbguard-row-sub'))
            kind = 'sub';
        if (kind === 'other')
            continue;
        const nat = l.get_preferred_width(-1)[1];
        const alloc = allWidth(l);
        const isClipped = alloc + 1 < nat;
        if (isClipped)
            clipped++;
        log(`SELFTEST ${kind} clipped=${isClipped} alloc=${Math.round(alloc)} ` +
            `nat=${Math.round(nat)} text="${l.text}"`);
    }
    log(`SELFTEST SUMMARY ${tag}: ${labels.length} labels, ${clipped} clipped`);
}

export function maybeRunSelfTest() {
    if (!GLib.getenv('USBGUARD_SELFTEST'))
        return false;

    log('SELFTEST starting');
    const mgr = new DeviceManager(new MockClient());
    mgr.open(0);

    // Measure after layout settles, once with defaults (hubs & onboard hidden),
    // once with options popover opened and hubs+onboard shown.
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
        report(mgr, 'defaults');
        mgr._optionsMenu.open(false);
        mgr._hubsItem.setToggleState(true);
        mgr._onboardItem.setToggleState(true);
        mgr._showHubs = true;
        mgr._showOnboard = true;
        mgr._render();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            report(mgr, 'hubs-onboard-shown');
            log(`SELFTEST optionsMenu open=${mgr._optionsMenu.isOpen} w=${Math.round(allWidth(mgr._optionsMenu.actor))}`);
            mgr._optionsMenu.close(false);
            log('SELFTEST done');
            try {
                global.context.terminate();
            } catch (e) {
                logError(e, 'SELFTEST terminate failed');
            }
            return GLib.SOURCE_REMOVE;
        });
        return GLib.SOURCE_REMOVE;
    });

    return true;
}
