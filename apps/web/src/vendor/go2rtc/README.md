# go2rtc player (vendored)

`video-rtc.js` is go2rtc's browser player, copied unmodified from
<https://github.com/AlexxIT/go2rtc/blob/v1.10.0/www/video-rtc.js>
(tag `v1.10.0`, commit `e220416fd477324be6d4e85491b1b2903a8bf4ee`, git blob `03466e9dcee9e48bac62db043e8c291a495c2733`).

It must match the go2rtc version in `compose.yaml` and the agent binaries (1.10.0). To update, replace the file
with the one from the new tag and update this note and the blob hash.

Copyright (c) 2022 Alexey Khit. Licensed under the MIT License; see `LICENSE` in this folder.

`video-rtc.d.ts` (types) is ours. Printhub's additions live in `src/components/camera-element.ts`, which
subclasses `VideoRTC` instead of editing this file.
