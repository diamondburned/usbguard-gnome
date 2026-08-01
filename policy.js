// The authenticated write path, shared by the Quick Settings toggle and the
// device manager. Writes go through `pkexec usbguard allow-device|block-device`
// rather than the D-Bus applyDevicePolicy method: on Fedora that method is
// gated by PolicyKit with `auth_admin` and is checked WITHOUT allowing user
// interaction, so it denies silently instead of prompting. pkexec uses the
// built-in org.freedesktop.policykit.exec action, which does raise the GNOME
// authentication dialog.

import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Target} from './usbguardClient.js';

const USBGUARD_BIN = '/usr/bin/usbguard';

// pkexec exit codes that mean "user declined", not a real failure:
//   126 = authentication dialog dismissed
//   127 = authorization could not be obtained (auth failed)
const PKEXEC_DISMISSED = 126;
const PKEXEC_NOT_AUTHORIZED = 127;

// Apply a device decision. Resolves to {status, stderr}; rejects only if the
// process could not be spawned.
export function applyDevicePolicy(id, target, permanent) {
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
export async function applyAndReport(id, target, permanent) {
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
