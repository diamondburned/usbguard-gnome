import Gio from 'gi://Gio';
import GObject from 'gi://GObject';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {UsbguardClient, Target, Event, deviceName, ruleTarget} from './usbguardClient.js';

const ICON = 'drive-removable-media-usb-symbolic';
const USBGUARD_BIN = '/usr/bin/usbguard';

// pkexec exit codes that mean "user declined", not a real failure:
//   126 = authentication dialog dismissed
//   127 = authorization could not be obtained (auth failed)
const PKEXEC_DISMISSED = 126;
const PKEXEC_NOT_AUTHORIZED = 127;

// Apply a device decision via `pkexec usbguard allow-device|block-device`.
// Using pkexec (not the D-Bus applyDevicePolicy method) is deliberate: it
// triggers a GNOME authentication prompt for each write, which the
// usbguard-dbus method does not do on Fedora. Resolves to {status, stderr};
// rejects only if the process could not be spawned.
function applyDevicePolicy(id, target, permanent) {
    const cmd = target === Target.ALLOW ? 'allow-device' : 'block-device';
    const argv = ['pkexec', USBGUARD_BIN, cmd];
    if (permanent)
        argv.push('-p');
    argv.push(String(id));

    return new Promise((resolve, reject) => {
        let proc;
        try {
            proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            reject(e);
            return;
        }
        proc.communicate_utf8_async(null, null, (p, res) => {
            try {
                const [, , stderr] = p.communicate_utf8_finish(res);
                resolve({status: p.get_exit_status(), stderr: (stderr || '').trim()});
            } catch (e) {
                reject(e);
            }
        });
    });
}

// Run applyDevicePolicy and surface only genuine failures to the user.
// A dismissed/denied auth prompt is a normal user choice, not an error.
async function applyAndReport(id, target, permanent) {
    try {
        const {status, stderr} = await applyDevicePolicy(id, target, permanent);
        if (status === 0 ||
            status === PKEXEC_DISMISSED ||
            status === PKEXEC_NOT_AUTHORIZED)
            return;
        logError(new Error(stderr || `usbguard exited ${status}`),
            'usbguard-gnome: apply failed');
        Main.notifyError(_('USBGuard'),
            stderr || _('Failed to change device policy.'));
    } catch (e) {
        logError(e, 'usbguard-gnome: pkexec could not be started');
        Main.notifyError(_('USBGuard'), _('Could not run usbguard.'));
    }
}

// Quick Settings menu that lists devices and lets the user flip each one
// between allowed and blocked (each flip prompts for authentication).
const UsbguardToggle = GObject.registerClass(
class UsbguardToggle extends QuickSettings.QuickMenuToggle {
    _init(client) {
        super._init({
            title: _('USBGuard'),
            iconName: ICON,
            toggleMode: false,
        });
        this._client = client;

        this.menu.setHeader(ICON, _('USB Devices'));
        this._section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._section);

        this.menu.connect('open-state-changed', (menu, open) => {
            if (open)
                this._rebuild();
        });
        this._policyId = this._client.connect('policy-changed',
            () => this._rebuild());

        this._rebuild();
    }

    async _rebuild() {
        this._section.removeAll();

        if (!this._client.available) {
            const item = new PopupMenu.PopupMenuItem(
                _('usbguard daemon unreachable'), {reactive: false});
            this._section.addMenuItem(item);
            this.subtitle = _('Unavailable');
            return;
        }

        let devices;
        try {
            devices = await this._client.listDevices('match');
        } catch (e) {
            logError(e, 'usbguard-gnome: listDevices failed');
            const item = new PopupMenu.PopupMenuItem(
                _('Could not list devices'), {reactive: false});
            this._section.addMenuItem(item);
            return;
        }

        let blocked = 0;
        for (const [id, rule] of devices) {
            const allowed = ruleTarget(rule) === Target.ALLOW;
            if (!allowed)
                blocked++;

            const item = new PopupMenu.PopupSwitchMenuItem(
                deviceName(rule, id), allowed);
            item.connect('toggled', (menuItem, state) => {
                this._onToggle(id, state);
            });
            this._section.addMenuItem(item);
        }

        this.subtitle = blocked > 0
            // Translators: %d is a device count
            ? _('%d blocked').format(blocked)
            : _('All allowed');
        this.checked = blocked === 0 && devices.length > 0;
    }

    async _onToggle(id, state) {
        await applyAndReport(id,
            state ? Target.ALLOW : Target.BLOCK, true);
        // Re-sync switches to the daemon's real state. On success the
        // DevicePolicyChanged signal also refreshes; this covers the case
        // where the user cancelled the auth prompt (switch must revert).
        if (this.menu.isOpen)
            this._rebuild();
    }

    destroy() {
        if (this._policyId)
            this._client.disconnect(this._policyId);
        this._policyId = 0;
        super.destroy();
    }
});

const UsbguardIndicator = GObject.registerClass(
class UsbguardIndicator extends QuickSettings.SystemIndicator {
    _init(client) {
        super._init();
        this._toggle = new UsbguardToggle(client);
        this.quickSettingsItems.push(this._toggle);
    }

    destroy() {
        this._toggle.destroy();
        super.destroy();
    }
});

export default class UsbguardExtension extends Extension {
    enable() {
        this._client = new UsbguardClient();
        this._source = null;

        this._presenceId = this._client.connect('device-presence-changed',
            (client, id, event, target, rule) =>
                this._onPresence(id, event, target, rule));

        this._indicator = new UsbguardIndicator(this._client);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;

        if (this._presenceId)
            this._client.disconnect(this._presenceId);
        this._presenceId = 0;

        this._client?.destroy();
        this._client = null;

        this._source?.destroy();
        this._source = null;
    }

    _onPresence(id, event, target, rule) {
        // Only prompt when a newly inserted device was blocked/rejected.
        if (event !== Event.INSERT || target === Target.ALLOW)
            return;
        this._notifyBlocked(id, deviceName(rule, id));
    }

    _ensureSource() {
        if (!this._source) {
            this._source = new MessageTray.Source({
                title: _('USBGuard'),
                iconName: ICON,
            });
            this._source.connect('destroy', () => (this._source = null));
            Main.messageTray.add(this._source);
        }
        return this._source;
    }

    _notifyBlocked(id, name) {
        const source = this._ensureSource();
        const notification = new MessageTray.Notification({
            source,
            title: _('USB device blocked'),
            body: name,
            urgency: MessageTray.Urgency.CRITICAL,
            iconName: ICON,
        });

        // Each action authenticates via pkexec before taking effect.
        notification.addAction(_('Allow once'),
            () => applyAndReport(id, Target.ALLOW, false));
        notification.addAction(_('Allow always'),
            () => applyAndReport(id, Target.ALLOW, true));
        notification.addAction(_('Keep blocked'),
            () => applyAndReport(id, Target.BLOCK, true));

        source.addNotification(notification);
    }
}
