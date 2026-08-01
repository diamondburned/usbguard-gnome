# USBGuard for GNOME

A GNOME Shell extension to allow/block USB devices from the desktop. It:

- pops a **critical notification** with **Allow once / Allow always / Keep
  blocked** buttons whenever usbguard blocks a newly inserted device, and
- adds a **Quick Settings** button that opens a **full-screen device manager**:
  search, hub filtering, hub-tree indentation, per-device Allow/Block, and a
  **Permanent rules** toggle. The Quick Settings button itself shows a live
  blocked count and lights up when a device needs attention.

**Reads** (device list, insert notifications) go over usbguard's system D-Bus
API (`org.usbguard1`). **Writes** (allow/block) go through
`pkexec usbguard …`, so each change pops a **GNOME authentication prompt** —
per-action authorization, no standing passwordless privilege.

Target: GNOME Shell 48–50 (developed against 50.3 / Fedora 44).

## How authorization works on Fedora

Fedora's `usbguard-dbus` is built with **PolicyKit**. Its D-Bus policy allows
anyone to *call* the API; each method is then gated by polkit:

| Action | polkit default | Effect |
|---|---|---|
| `listDevices`, read params | `allow_active=yes` | works for the active user, no prompt |
| `applyDevicePolicy` (allow/block) | `allow_active=auth_admin` | requires admin authentication |

Crucially, `usbguard-dbus` checks `applyDevicePolicy` **without allowing user
interaction**, so calling it over D-Bus just returns *"Not authorized"* — it
never prompts. That's why this extension does writes with `pkexec usbguard …`
instead: `pkexec` uses the built-in `org.freedesktop.policykit.exec` action,
which *does* raise the GNOME auth dialog. Result: no custom polkit rule and no
`usbguard add-user` grant are needed — you just authenticate as an admin
(a `wheel` member) each time you allow or block a device.

## 1. Install usbguard + the D-Bus bridge

On Fedora the D-Bus component is a **separate package** (`usbguard-dbus`).

```bash
sudo dnf install usbguard usbguard-dbus
# Generate a policy from the devices currently attached, so your keyboard,
# mouse, webcam, internal hubs, etc. keep working after enforcement starts:
sudo sh -c 'usbguard generate-policy > /etc/usbguard/rules.conf'
sudo systemctl enable --now usbguard.service usbguard-dbus.service
sudo systemctl restart usbguard.service
```

> ⚠️ Enabling usbguard **before** generating a policy can block the very USB
> keyboard you need to log in with. Always generate the policy first.

Confirm the bridge is up and reachable from your user session:

```bash
systemctl is-active usbguard-dbus.service           # -> active
gdbus call --system --dest org.usbguard1 \
  --object-path /org/usbguard1/Devices \
  --method org.usbguard.Devices1.listDevices "match" # -> prints devices
```

## 2. Install the extension

```bash
UUID=usbguard-gnome@dhon
DEST=~/.local/share/gnome-shell/extensions/$UUID
mkdir -p "$DEST"
cp metadata.json extension.js usbguardClient.js policy.js \
   deviceManager.js selftest.js stylesheet.css "$DEST"/
```

Reload GNOME Shell so it picks up the new extension:

- **Wayland** (Fedora default): log out and back in.
- **Xorg**: `Alt+F2`, type `r`, Enter.

Enable it:

```bash
gnome-extensions enable usbguard-gnome@dhon
```

## 3. Test it

Watch the extension's log output in one terminal:

```bash
journalctl -f -o cat /usr/bin/gnome-shell | grep -i usbguard
```

Then plug in a USB stick. usbguard blocks it (unknown device), and you should
see the notification with the three action buttons. Click one — a GNOME
**authentication dialog** appears; after you authenticate:

- **Allow once** — device works now; reverts on replug.
- **Allow always** — writes a permanent `allow` rule.
- **Keep blocked** — writes a permanent `block` rule.

Open the **USBGuard** button in Quick Settings to get the full-screen manager:
search for a device, toggle **Show hubs** to reveal internal hubs, and use
**Allow** / **Block** per device. **Permanent rules** controls whether those
buttons write a lasting rule or only apply until replug — the same distinction
as *Allow always* vs. *Allow once* above.

Cross-check from the CLI:

```bash
usbguard list-devices          # shows current allow/block state
```

You can also exercise the write path directly (this will prompt for auth):

```bash
usbguard list-devices
pkexec usbguard block-device <id>
pkexec usbguard allow-device <id>
```

## Troubleshooting

- **No authentication dialog / nothing happens on click** — a polkit agent
  isn't running, or you cancelled it. Under GNOME the agent is built in;
  check `journalctl -f -o cat /usr/bin/gnome-shell | grep -i usbguard`.
- **"usbguard daemon unreachable"** in the device manager, or **"Unavailable"**
  under the Quick Settings button — `usbguard-dbus.service` isn't running (or
  `usbguard-dbus` isn't installed). `systemctl status usbguard-dbus.service`.
- **No notification on insert** — the device may already match an `allow`
  rule. Confirm with `usbguard list-devices` (allowed devices don't prompt).
- **Auth prompt appears but you can't authenticate** — you need to be an
  administrator (in the `wheel` group) to satisfy `auth_admin`.

## Want passwordless instead?

If you'd rather trade authentication for one-click convenience on a
single-user machine, drop a polkit rule granting `wheel` the device action:

```javascript
// /etc/polkit-1/rules.d/49-usbguard.rules
polkit.addRule(function(action, subject) {
    if (action.id == "org.usbguard.Devices1.applyDevicePolicy" &&
        subject.active && subject.isInGroup("wheel")) {
        return polkit.Result.YES;
    }
});
```

Then revert the extension's write path to the D-Bus `applyDevicePolicy` method
(it succeeds once the rule is in place). This is the weaker posture: any active
`wheel`-session process can change USB policy with no prompt.

## Architecture notes

- `usbguardClient.js` — read-only wrapper over a `Gio.DBusProxy` on the
  **system** bus (`Gio.DBus.system`). Exposes `listDevices`, rule-parsing
  helpers (`deviceName`, `ruleTarget`, `isHub`, `deviceInfo` — port, hash,
  parent hash, connect type), and re-emits `DevicePresenceChanged` /
  `DevicePolicyChanged` as GObject signals.
- `policy.js` — the shared authenticated write path:
  `pkexec usbguard allow-device|block-device`, used by both the notification
  actions and the device manager.
- `extension.js` — a `SystemIndicator` + `QuickToggle` that opens the device
  manager and shows the blocked count, plus a `MessageTray` handler
  (GNOME 46+ notification API) for insert prompts.
- `deviceManager.js` — the full-screen `ModalDialog`: search, show/hide hubs,
  hub-tree indentation, per-device Allow/Block, permanent-rule toggle, and
  live refresh on D-Bus signals. Width is set with `set_size()` measured on
  idle, because `St.ScrollView` ignores CSS sizing.
- `stylesheet.css` — device manager styling.
- `selftest.js` / `run-selftest.sh` — headless layout harness (see below).

## Developing without logging out

Wayland can't reload an extension in place, so layout changes normally cost a
logout. `run-selftest.sh` instead launches a throwaway headless `gnome-shell`
(software GL, no display, mock usbguard client) that builds the device manager
and logs each label's allocated vs. natural width:

```bash
./run-selftest.sh            # or: ./run-selftest.sh 2560x1440
```

It reports container widths, any `clipped=true` labels, and a summary line, so
clipping/sizing regressions are measurable rather than eyeballed. The harness
is gated on `USBGUARD_SELFTEST=1` and is a no-op in a normal session. It reads
`enabled-extensions` from dconf, so copy your changes into the install dir
(step 2) and enable the extension first.
