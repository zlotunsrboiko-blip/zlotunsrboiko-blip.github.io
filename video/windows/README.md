# Windows background renderer

Use existing repository and current Cloudflare deployment. No new hosting plan, port, or service. Python 3 and FFmpeg/ffprobe must already be installed; on Windows the trusted Winget package `Gyan.FFmpeg` is one installation option.

1. With the new Worker version deployed, open PowerShell as the Windows owner and run `video/windows/configure.ps1` with the existing independent renderer secret and the token for the existing ZlotunVideoStudioBot. Prompts are hidden. The script verifies both credentials read-only (no jobs claimed), encrypts them with Windows DPAPI for this Windows user, ACL-restricts the state directory, and registers a limited user task. No credentials enter Git or command-line arguments.
2. Add `-Start` to also start the task now, or run `Start-ScheduledTask -TaskName ZlotunVideoWorker`. It will start again at user logon, in the background. Stop with `Stop-ScheduledTask -TaskName ZlotunVideoWorker`.
3. The worker claims a single job, sends heartbeats every 25 seconds, caches only the verified advert and job media (local working data expires after 24 hours), and returns private MP4s to the existing cabinet. `auto-bridge` chooses the existing official webhook notifier or existing polling mode; it refuses an unrelated webhook. It does not publish on social media. Buffer remains an explicit draft/queue action in the cabinet.
4. View local non-secret logs in `%LOCALAPPDATA%\ZlotunVideoWorkerState`. The cabinet should show renderer online throughout work. To verify credentials only, the setup script calls `telegram_poller.py check`. Verify a synthetic media job and the result in the private preview before using the live queue.

If existing credentials cannot be recovered, stop here; they cannot be read from Cloudflare's secret dashboard. The owner must provide the existing values securely, or separately approve a scoped rotation. Do not recover, expose or overwrite other account credentials.
