# Agent Notebook on your phone

Use Agent Notebook from anywhere while your laptop stays on at home.

## Set up once

1. **Laptop:** install [Tailscale](https://tailscale.com/download) and sign in.
2. **Phone:** install Tailscale from the Play Store, sign in with the same account, switch it on.
3. **Phone:** install `AgentNotebook-phone.apk`.
4. **Laptop:** double-click `start.bat` (Windows), `start.command` (Mac) or `start.sh` (Linux) in this folder. A page opens.
5. **Phone:** point the camera at the square on that page, tap **Open Agent Notebook**, then **Connect**.

If the page asks you to turn on the secure link, click it. That is needed once. On Linux, also run `sudo tailscale set --operator=$USER` once.

## Every day after

Laptop on, plugged in, lid open, with the start window running. Open the app on your phone. That is all.

The start window also starts Agent Notebook if it is not running, and keeps the laptop from going to sleep.

## Who can get in

- Only devices signed in to your Tailscale account can reach the laptop. Nothing is put on the public internet.
- Each phone also needs its own secret, given once by scanning. Lost a phone? Open the laptop page and press **Remove**.
- A connected phone can do what you can do at the laptop, including spending your AI keys and running agent tools on the laptop. Keep its screen lock on.
- Tailscale's certificate for the secure link lists your laptop's name in a public certificate log.

## Counting users

Once a day the phone app sends a random number so its maker can count users. Nothing else: no names, no keys, nothing you typed, nothing about your phone. The first screen has a tick box for it, and later you can hold the app icon and choose **Settings**. The laptop side sends nothing.

## Build the app yourself

Needs `javac`, `aapt`, `dalvik-exchange`, `zipalign`, `apksigner` and an Android platform jar:

```sh
ANDROID_JAR=android-all.jar KEYSTORE=my.keystore KEYPASS=secret android/build.sh AgentNotebook-phone.apk
```

## While a step is running

Keep the app open, or switch to another app. Swiping it away stops the step, the same as closing the page on the laptop.
