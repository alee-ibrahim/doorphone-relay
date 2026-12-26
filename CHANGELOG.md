# Changelog

## 0.1.0 (not released yet)

First release.

- Takes direct-IP SIP calls from door phones as one more monitor, and emits `ring` and `end` (`answered-elsewhere`, `cancelled`, `timeout`, `answered`, `closed`).
- `answerAndHangUp()` stops the other monitors.
- Reads the camera over RTSP only while the bell rings, repairs key pictures sent as one unit, and sends H.264 to browsers over WebSocket. `doorphone-relay/browser` shows it on a canvas.
- Only listed addresses are heard; calls played again, second calls and too many rings are ignored.
- `doorphone-relay/testing` and `doorphone-sim`: a pretend door phone, camera and monitor.
