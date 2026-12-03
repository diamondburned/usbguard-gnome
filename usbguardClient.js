// D-Bus client for the usbguard daemon (org.usbguard1) on the SYSTEM bus.
//
// The daemon runs as root and exposes its IPC over D-Bus via the
// usbguard-dbus.service unit. The logged-in user must be granted access
// (see README: `usbguard add-user ...`), otherwise applyDevicePolicy calls
// return an "access denied" error.

import Gio from 'gi://Gio';
import GObject from 'gi://GObject';

// Introspection XML for the org.usbguard.Devices1 interface.
// Only the members this extension uses are declared.
const DevicesIface = `
<node>
  <interface name="org.usbguard.Devices1">
    <method name="listDevices">
      <arg type="s" name="query" direction="in"/>
      <arg type="a(us)" name="devices" direction="out"/>
    </method>
    <method name="applyDevicePolicy">
      <arg type="u" name="id" direction="in"/>
      <arg type="u" name="target" direction="in"/>
      <arg type="b" name="permanent" direction="in"/>
      <arg type="u" name="rule_id" direction="out"/>
    </method>
    <signal name="DevicePresenceChanged">
      <arg type="u" name="id"/>
      <arg type="u" name="event"/>
      <arg type="u" name="target"/>
      <arg type="s" name="device_rule"/>
      <arg type="a{ss}" name="attributes"/>
    </signal>
    <signal name="DevicePolicyChanged">
      <arg type="u" name="id"/>
      <arg type="u" name="target_old"/>
      <arg type="u" name="target_new"/>
      <arg type="s" name="device_rule"/>
      <arg type="u" name="rule_id"/>
      <arg type="a{ss}" name="attributes"/>
    </signal>
    <signal name="DevicePolicyApplied">
      <arg type="u" name="id"/>
      <arg type="u" name="target_new"/>
      <arg type="s" name="device_rule"/>
      <arg type="u" name="rule_id"/>
      <arg type="a{ss}" name="attributes"/>
    </signal>
  </interface>
</node>`;

// Policy target for a device.
export const Target = {
    ALLOW: 0,
    BLOCK: 1,
    REJECT: 2,
};

// DevicePresenceChanged event kind.
export const Event = {
    PRESENT: 0,
    INSERT: 1,
    UPDATE: 2,
    REMOVE: 3,
};

// Special rule IDs from usbguard's Rule class.
// Explicit rules in rules.conf have IDs >= 1 (and < LastID).
export const RuleId = {
    ROOT: 0,
    IMPLICIT: 0xfffffffe,
};

const BUS_NAME = 'org.usbguard1';
const OBJECT_PATH = '/org/usbguard1/Devices';

// Pull a human name out of a usbguard device rule string, e.g.
//   block id 1d6b:0003 serial "0000:00:14.0" name "xHCI Host Controller" ...
// Falls back to the "id VID:PID" token, then to the numeric device id.
export function deviceName(rule, id) {
    const name = rule.match(/\bname "([^"]*)"/);
    if (name && name[1])
        return name[1];
    const vidpid = rule.match(/\bid (\S+)/);
    if (vidpid)
        return vidpid[1];
    return `Device ${id}`;
}

// Parse the leading target token of a rule string ("allow"/"block"/"reject").
export function ruleTarget(rule) {
    const word = rule.trim().split(/\s+/, 1)[0];
    switch (word) {
    case 'allow':
        return Target.ALLOW;
    case 'reject':
        return Target.REJECT;
    default:
        return Target.BLOCK;
    }
}

// Pull a quoted attribute out of a rule string, e.g. ruleAttr(rule, 'via-port')
// on `... via-port "3-3.2" ...` returns "3-3.2". Returns '' if absent.
export function ruleAttr(rule, key) {
    const m = rule.match(new RegExp(`\\b${key} "([^"]*)"`));
    return m ? m[1] : '';
}

// True when every USB interface this device exposes is hub-class (09). Root
// hubs and the internal/dock hub tiers are pure noise in the device list;
// this is the robust, name-independent way to spot them. Interfaces look like
// `with-interface 09:00:00` or `with-interface { 09:00:01 09:00:02 }`.
export function isHub(rule) {
    const m = rule.match(/with-interface\s+(\{[^}]*\}|\S+)/);
    if (!m)
        return false;
    const tokens = m[1].replace(/[{}]/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0)
        return false;
    return tokens.every(t => t.startsWith('09:'));
}

// Parse a usbguard device rule into the fields the UI needs. `hash`/`parentHash`
// let callers reconstruct the physical hub topology (parent-hash points at the
// hash of the device one tier up).
export function deviceInfo(id, rule) {
    const vidpidMatch = rule.match(/\bid (\S+)/);
    const connectType = ruleAttr(rule, 'with-connect-type');
    return {
        id,
        rule,
        name: deviceName(rule, id),
        vidpid: vidpidMatch ? vidpidMatch[1] : '',
        port: ruleAttr(rule, 'via-port'),
        hash: ruleAttr(rule, 'hash'),
        parentHash: ruleAttr(rule, 'parent-hash'),
        connectType,
        target: ruleTarget(rule),
        isHub: isHub(rule),
        isOnboard: connectType === 'not used',
    };
}

export const UsbguardClient = GObject.registerClass({
    Signals: {
        // id, event, target, deviceRule
        'device-presence-changed': {
            param_types: [
                GObject.TYPE_UINT, GObject.TYPE_UINT,
                GObject.TYPE_UINT, GObject.TYPE_STRING,
            ],
        },
        // id, targetNew, deviceRule, ruleId
        'device-policy-applied': {
            param_types: [
                GObject.TYPE_UINT, GObject.TYPE_UINT,
                GObject.TYPE_STRING, GObject.TYPE_UINT,
            ],
        },
        // Fired once we know whether the daemon is reachable.
        'ready': { param_types: [GObject.TYPE_BOOLEAN] },
        'policy-changed': {},
    },
}, class UsbguardClient extends GObject.Object {
    _init() {
        super._init();
        this._available = false;

        const Wrapper = Gio.DBusProxy.makeProxyWrapper(DevicesIface);
        this._proxy = Wrapper(
            Gio.DBus.system, BUS_NAME, OBJECT_PATH,
            (proxy, error) => {
                if (error) {
                    logError(error, 'usbguard-gnome: cannot reach org.usbguard1');
                    this._available = false;
                } else {
                    this._available = true;
                }
                this.emit('ready', this._available);
            });

        this._presenceId = this._proxy.connectSignal(
            'DevicePresenceChanged',
            (proxy, sender, [id, event, target, rule]) => {
                this.emit('device-presence-changed', id, event, target, rule);
            });

        this._policyId = this._proxy.connectSignal(
            'DevicePolicyChanged',
            () => this.emit('policy-changed'));

        this._appliedId = this._proxy.connectSignal(
            'DevicePolicyApplied',
            (proxy, sender, [id, target, rule, ruleId]) => {
                this.emit('device-policy-applied', id, target, rule, ruleId);
            });
    }

    get available() {
        return this._available;
    }

    // Returns a Promise<Array<[id:number, rule:string]>>.
    // query 'match' matches every device.
    listDevices(query = 'match') {
        return new Promise((resolve, reject) => {
            this._proxy.listDevicesRemote(query, (result, error) => {
                if (error)
                    reject(error);
                else
                    resolve(result[0]);
            });
        });
    }

    // NOTE: writes (allow/block) are NOT done over D-Bus. On Fedora the
    // usbguard-dbus applyDevicePolicy method is gated by PolicyKit with
    // `auth_admin` and is checked WITHOUT allowing user interaction, so it
    // denies silently instead of prompting. Writes go through
    // `pkexec usbguard allow-device/block-device` in extension.js instead,
    // which triggers the GNOME authentication dialog. This client is
    // read-only: listDevices + presence/policy signals.

    destroy() {
        if (this._proxy && this._presenceId)
            this._proxy.disconnectSignal(this._presenceId);
        if (this._proxy && this._policyId)
            this._proxy.disconnectSignal(this._policyId);
        if (this._proxy && this._appliedId)
            this._proxy.disconnectSignal(this._appliedId);
        this._presenceId = 0;
        this._policyId = 0;
        this._appliedId = 0;
        this._proxy = null;
    }
});
