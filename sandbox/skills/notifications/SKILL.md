---
name: notifications
description: "Real phone notifications in the Expo app: reminders at set times, a follow-up nudge, a timer that rings in the background. Load whenever the brief says notify, notification, remind, reminder, alert, alarm, nudge or push."
---

# Local notifications (Expo SDK 54)

A reminder the user only sees while the app is open is not a reminder. When the brief asks for notifications, reminders,
nudges or alarms, the app must **schedule real OS notifications** that fire with the app closed. An in-app banner may be
added on top, never instead.

Everything goes through the installed helper `@/lib/notifications` (it wraps `expo-notifications`, creates the Android
channel and never throws). Do not import `expo-notifications` directly and do not write your own wrapper.

```ts
import {
  notificationsSupported,       // false in the web preview
  requestNotificationPermission, // ask; resolves true when allowed
  notificationsAllowed,          // check without asking
  scheduleWeekly,   // (id, day 0-6 Sun-Sat, hour, minute, { title, body })
  scheduleDaily,    // (id, hour, minute, content)
  scheduleAt,       // (id, Date, content) one-off, ignored if in the past
  scheduleIn,       // (id, seconds, content) one-off, e.g. a rest timer
  cancelNotification,            // (id)
  cancelNotificationsWithPrefix, // ('gym-') before re-scheduling a set
  scheduledNotificationIds,
} from '@/lib/notifications';
```

## The pattern (copy it)

1. **One sync function owns the schedule.** Give every notification a stable id with a prefix per kind (`gym-1` for Monday's
   reminder, `nudge-2026-11-05`, `timer-rest`). The function cancels the prefix, then schedules from the current state:

   ```ts
   export async function syncGymReminders(reminders: Record<number, string | null>, name: string) {
     await cancelNotificationsWithPrefix('gym-');
     for (const [day, time] of Object.entries(reminders)) {
       if (!time) continue; // rest day
       const [h, m] = time.split(':').map(Number);
       await scheduleWeekly(`gym-${day}`, Number(day), h, m, { title: 'Gym time', body: `${name}, your session starts now.` });
     }
   }
   ```

2. **Call it whenever the inputs change** (setup finished, a time edited, a reminder toggled, data imported or reset) and once
   on app start from the root layout (`useEffect` in `app/_layout.tsx`): schedules survive reboots on iOS but a data import or
   reinstall needs them rebuilt. Re-scheduling the same ids is idempotent.
3. **Ask for permission at a meaningful moment:** the last step of onboarding ("Turn on reminders"), or when the user turns a
   reminder on in Settings. Never on a cold start before the user has seen the app. If it resolves `false`, keep the times saved,
   show a small "Notifications are off; turn them on in your phone's Settings" row, and keep the in-app banner.
4. **Follow-up nudges are one-off schedules that you cancel.** "Nudge again an hour later if the task is not done": schedule
   `scheduleAt('nudge-<yyyy-mm-dd>', reminderTime + 60 min, ...)` together with the reminder for today, and
   `cancelNotification('nudge-<yyyy-mm-dd>')` the moment the task is checked off. Re-run on app start for today.
5. **Timers that must ring in the background** (rest timer, focus timer): `scheduleIn('timer-rest', seconds, ...)` when it starts,
   `cancelNotification('timer-rest')` when it is skipped, reset or finishes in the foreground. Keep the in-app countdown and the
   `Vibration`/`haptic` for the foreground case.
6. **Settings shows the truth:** a row per reminder kind with its time, an on/off switch, and the permission state. A reset or
   delete-all-data action calls `cancelNotificationsWithPrefix('')`.
7. **Web preview:** `notificationsSupported` is `false` there and every call is a no-op. Render the settings normally and add a
   one-line caption "Reminders ring on your phone". Never hide the feature in the preview.

## Copy

Notification text is product copy: short title (2-4 words), a body that names the thing and the time, in the app's voice
("Your dumbbells miss you. Leg day at 6 PM."). No emoji unless the brand uses them.

## Do not

- Do not edit `app.json` for notifications; nothing is needed there.
- Do not add a push-notification server, `getExpoPushTokenAsync` or any account: local schedules need neither.
- `expo-notifications` is installed in this template (`package.json` lists `"expo-notifications": "~0.32.17"`). An app
  generated before it was added may lack that line: add it to `dependencies` (the package is already in `node_modules`; the
  line is what the phone build installs). Never run `npm install`.
