# macOS 서비스 등록 (LaunchDaemon)

`run.sh`를 macOS `launchd`의 **LaunchDaemon**으로 등록해, 재부팅 후 콘솔 창 없이 자동 실행한다.
`service.sh` 하나로 시작/중지/부팅 시 활성화/비활성화를 제어한다.

## 왜 LaunchDaemon인가

- 이 Mac은 FileVault가 켜져 있고 자동 로그인이 설정되어 있지 않다.
- `LaunchAgent`는 **사용자 GUI 로그인 이후**에만 시작되므로, 재부팅 후 로그인 화면에 머무는 동안 서버가 뜨지 않는다.
- `LaunchDaemon`은 디스크 잠금 해제(FileVault preboot 인증) 후 **GUI 로그인 없이** 시작된다.
- 단, `UserName`을 `hyeon`으로 지정해 프로세스와 SMB 마운트가 사용자 소유로 생성되게 했다.

> FileVault 특성상 전원이 꺼진 뒤에는 최초 1회 디스크 잠금 해제가 필요하다. 그 전에는 어떤 서비스도 시작될 수 없다.

## 구성 파일

| 파일 | 역할 |
| --- | --- |
| `run.sh` | `smb.env` 로드 후 `SMB_MANAGED=1`로 `ffmpeg-server.js`를 `exec`. SMB 마운트는 서버가 요청 시점에 수행 |
| `smb.env` | SMB 접속 정보. **git 제외, mode 600** |
| `launchd/com.hyeon.thumbnail-extract-server.plist` | plist 템플릿 (`__SERVICE_DIR__`, `__SERVICE_USER__`, `__LOG_DIR__` 치환) |
| `service.sh` | 설치/제거/시작/중지/활성화/비활성화/상태/로그 CLI |

설치 위치와 이름:

- Label: `com.hyeon.thumbnail-extract-server`
- Plist: `/Library/LaunchDaemons/com.hyeon.thumbnail-extract-server.plist`
- 로그: `~/Library/Logs/thumbnail-extract-server/service.log`, `service.error.log`

## SMB 연결 방식

SMB 서버는 상시 켜져 있지 않다는 전제로 동작한다.

- SMB가 꺼져 있어도 HTTP 서버(`:3002`)는 항상 리슨한다. **주기적 마운트 재시도 타이머는 없다.**
- `/decode` 또는 `/image-preview` 요청이 들어왔을 때 마운트가 없으면 `mount_smbfs -N`으로 1회 마운트한다. 동시 요청은 하나의 마운트를 공유한다.
- 마운트된 상태에서 `404 Video not found`가 나오면 stale 마운트로 보고 `umount` → 재마운트 → 경로 탐색 1회 재시도한다.
- ffmpeg가 `No such file or directory`, `Input/output error` 등 SMB 장애 징후로 실패하면 현재 요청은 오류로 반환하고 재연결만 트리거한다.
- SMB가 꺼져 있어 마운트에 실패하면 `503 {success:false,error:"SMB media share is unavailable"}`을 반환하고 서버는 계속 살아 있다.
- `SMB_RETRY_COOLDOWN_MS`(기본 10000) 동안은 재시도를 억제해 요청 폭주 시 마운트 폭주를 막는다.
- 상태 확인: `curl -s http://127.0.0.1:3002/healthz`의 `smb` 항목 (`mounted`, `attempts`, `failures`, `remounts`, `lastError`).
- 서비스 시작 직후 `status`에서 `SMB mount: not mounted`가 보이는 것은 정상이다. 첫 디코딩 요청이 들어올 때 마운트된다.

필요하면 `smb.env`에 아래 값을 추가할 수 있다.

```bash
SMB_MOUNT_TIMEOUT_MS=15000
SMB_RETRY_COOLDOWN_MS=10000
SMB_FORCE_UMOUNT=1
```

## BrowserV2 사진 프리뷰

메인 페이지 카드의 `<img src>`에 디코딩 서버의 GET URL을 사용한다. 4분할 카드는 `320`, 단독 카드는 `640`으로 시작한다. 뷰어에는 기존 원본 URL을 사용한다.

```js
const url = new URL('/image-preview', decoderOrigin);
url.search = new URLSearchParams({ path: 'drvs/photos/한글 사진.jpg', size: '320' });
img.src = url.href;
```

`path`에 미디어 경로 문자열을 그대로 넘기면 `URLSearchParams`가 한 번 인코딩하고 Express가 한 번 해석한다. 기본 설정에서 `drvs/...`는 `BASE_DIR/drvs/...`에 대응한다. `MEDIA_ROOT`를 따로 설정하면 이 경로가 해당 루트와 실제 파일 경로 경계 안에 있어야 한다. 외부 볼륨의 사진은 SMB 공유가 해당 경로를 `drvs/...` 아래에 제공해야 한다. 일반적인 별도 Origin의 `<img>` 표시는 가능하며, BrowserV2의 CSP가 있으면 `img-src`에서 디코딩 Origin을 허용한다. HTTPS 페이지에는 브라우저가 신뢰하는 HTTPS 디코딩 주소를 사용한다. 예를 들어 TLS 프록시에서 `https://decoder.example.com/image-preview`를 Mac mini의 HTTP 서비스로 연결할 수 있다.

성공 응답은 `200`, `Content-Type: image/jpeg`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`와 JPEG 본문이다. JPEG(EXIF 방향 반영), PNG, 정적 WebP를 지원한다. 긴 변을 요청 크기 이하로 축소하고 작은 이미지는 원본 픽셀 크기를 유지한다. FFmpeg의 원본 픽셀 제한은 67,108,864픽셀이며 입력 파일은 최대 64 MiB, 출력 버퍼는 최대 2 MiB다. 축소본은 응답 메모리에서 처리한다.

| 상태 | 조건 |
| --- | --- |
| 400 | 상대 경로 또는 크기 값이 잘못됨 |
| 403 | 실제 경로가 저장소 밖에 있거나 파일 접근이 거부됨 |
| 404 | 이미지 파일이 없음 |
| 415 | 지원 범위 밖의 확장자(HEIC 등) 또는 디코딩할 수 없는 이미지 |
| 422 | 빈 파일 또는 픽셀·입력 파일 크기 한도 초과 |
| 500 | FFmpeg 실행 또는 출력 처리 실패 |
| 503 | SMB 사용 불가 또는 프리뷰 큐 포화. 큐 포화 시 `Retry-After: 1` |
| 504 | 큐 대기, SMB 마운트, 파일 해석과 변환을 합쳐 18초 초과 |

프리뷰는 기본 2개 동시 실행과 16개 대기 슬롯을 사용한다. `IMAGE_PREVIEW_CONCURRENT`는 2~4로 설정할 수 있다. 프리뷰 프로세스는 디코더, 필터, 인코더 각각에 스레드 1개를 지정하며 영상 큐 슬롯은 영상 요청에 할당된다. 프리뷰에서 파일이 없으면 404를 반환한다. 요청 시 최초 SMB 마운트는 기존 영상 경로와 공유한다.

## 영상 키프레임 썸네일

`POST /decode-keyframe`은 요청 시점 전후의 키프레임 중 시간상 가장 가까운 프레임을 반환한다. 두 프레임의 거리가 같으면 앞쪽 프레임을 선택한다. 영상의 시작이나 끝 근처에서 후보가 한쪽에만 있으면 그 프레임을 선택한다. `seekTime`은 영상 타임라인 시작 기준 초 단위의 0 이상 숫자다.

```bash
curl -fsS -H 'Content-Type: application/json' \
  --data '{"videoPath":"drvs/p505_2tb/noise-4k60-50mbps-60s.mp4","seekTime":3.7}' \
  http://127.0.0.1:3002/decode-keyframe
```

성공 응답의 `base64`는 JPEG 데이터 URL이며, `keyframeTime`은 선택된 프레임의 실제 시간(초)이다. 예제 영상의 응답은 `{"success":true,"base64":"data:image/jpeg;base64,…","keyframeTime":4}` 형태다. 호출자는 같은 영상의 `keyframeTime`을 비교해 장면 목록의 중복을 제거할 수 있다. 정확한 시점의 프레임에는 기존 `POST /decode`를 사용한다.

키프레임 요청은 기존 영상 큐, 미디어 경로 경계와 SMB 마운트를 사용한다. `ffprobe`는 영상 패킷의 키프레임 타임스탬프를 읽고 `ffmpeg`는 선택한 키프레임을 JPEG로 출력한다. 사용할 키프레임이 없으면 `422`, 처리 시간이 초과되면 `504`를 반환한다. 검색이나 디코딩 단계에 사용할 인덱스가 부정확하면 파일 앞에서 다시 읽을 수 있다.

같은 원본의 영상 시작 시각과 코덱은 실제 경로·수정 시각·크기를 기준으로 최대 15분간 메모리에 보관한다. 같은 원본의 동시 메타데이터 조회도 공유한다.

`POST /decode-keyframes`는 한 영상의 시각 1~8개를 받아 일괄 처리한다.

```json
{"videoPath":"drvs/photos/example.mp4","seekTimes":[3.7,4.2,6.1]}
```

```json
{
  "success": true,
  "results": [
    {"seekTime":3.7,"keyframeTime":4},
    {"seekTime":4.2,"keyframeTime":4},
    {"seekTime":6.1,"keyframeTime":6}
  ],
  "frames": [
    {"keyframeTime":4,"base64":"data:image/jpeg;base64,…"},
    {"keyframeTime":6,"base64":"data:image/jpeg;base64,…"}
  ]
}
```

`results`는 입력 순서를 유지한다. 항목 하나의 추출이 실패하면 해당 항목에 `status`와 `error`가 반환된다. 호출자는 `keyframeTime`으로 `frames`의 JPEG와 연결한다. 같은 키프레임의 JPEG는 일괄 응답에 한 번 포함된다.

서버는 가장 이른 시각과의 차이가 10초 이내인 요청을 같은 패킷 탐색에 묶는다. 멀리 떨어진 시각은 별도로 탐색해 사이 구간을 읽는 양을 제한한다. 일괄 요청 하나가 기존 영상 큐 슬롯 하나와 전체 FFmpeg 작업 시간 예산을 공유하며, 누적 JPEG 원본 바이트 한도는 16 MiB다.

## 설치

`/Library/LaunchDaemons`와 `system` 도메인 조작에 `sudo` 권한이 필요하다.

```bash
cd ~/workspace/thumbnail_extract_server

# 1) 현재 콘솔에서 돌고 있는 run.sh를 먼저 중지한다 (Ctrl+C).
#    포트 3002가 사용 중이면 install이 안전하게 중단된다.

# 2) 설치 + 부팅 시 활성화 + 즉시 시작
./service.sh install
```

`install`은 다음을 수행한다.

1. `smb.env` 존재/권한(600) 확인
2. 로그 디렉터리 생성 및 소유자를 현재 사용자로 설정
3. plist 템플릿을 실제 경로/사용자로 치환하고 `plutil -lint` 검증
4. `root:wheel 644`로 `/Library/LaunchDaemons`에 설치
5. `launchctl enable system/com.hyeon.thumbnail-extract-server`
6. `launchctl bootstrap system ...`로 즉시 시작

## 명령

```bash
./service.sh status       # 설치/활성화/로드/실행/포트/SMB/health/최근 로그
./service.sh start        # 지금 시작 (부팅 시 활성화 상태 유지)
./service.sh stop         # 지금 중지 (다음 부팅 때는 다시 시작)
./service.sh restart      # 지금 재시작
./service.sh enable       # 부팅 시 자동 시작 활성화 + 지금 시작
./service.sh disable      # 부팅 시 자동 시작 비활성화 + 지금 중지
./service.sh logs         # 최근 로그 100줄
./service.sh logs -f      # 로그 follow
./service.sh uninstall    # 중지 + 비활성화 + plist 제거 (로그 유지)
./service.sh uninstall --purge-logs  # 로그까지 제거
```

동작 차이:

- `stop`은 `launchctl bootout`으로 job을 내리고 SMB 마운트를 해제한다. **비활성화는 하지 않으므로** 다음 부팅 때 다시 시작된다.
- `disable`은 `launchctl disable` 상태를 저장해 **다음 부팅부터 시작되지 않게** 하고, 지금 실행 중이면 중지한다.
- `enable`은 저장된 disable 상태를 해제하고, 로드되어 있지 않으면 지금 시작한다.
- `install`/`enable`/`start`는 포트 3002가 다른 프로세스(기존 콘솔 `run.sh` 등)에 점유되어 있으면 중단한다.

내부적으로 사용하는 `launchctl` 명령:

```bash
sudo launchctl bootstrap system /Library/LaunchDaemons/com.hyeon.thumbnail-extract-server.plist
sudo launchctl bootout system/com.hyeon.thumbnail-extract-server
sudo launchctl kickstart -k system/com.hyeon.thumbnail-extract-server
sudo launchctl enable system/com.hyeon.thumbnail-extract-server
sudo launchctl disable system/com.hyeon.thumbnail-extract-server
launchctl print system/com.hyeon.thumbnail-extract-server
```

## 검증 절차

```bash
./service.sh status
curl -s http://127.0.0.1:3002/healthz        # smb.mounted == false 여도 status=ok

# SMB가 꺼진 상태
curl -s -o /dev/null -w '%{http_code}\n' -H 'Content-Type: application/json' \
  -d '{"videoPath":"drvs/testmedia/recur/top1.mp4","seekTime":0}' \
  http://127.0.0.1:3002/decode              # 503, 서버는 계속 실행

# SMB를 켠 뒤 같은 요청 -> 요청 시점에 마운트되고 200
curl -s -o /dev/null -w '%{http_code}\n' -H 'Content-Type: application/json' \
  -d '{"videoPath":"drvs/testmedia/recur/top1.mp4","seekTime":0}' \
  http://127.0.0.1:3002/decode

./service.sh stop
./service.sh status        # Running: no, Port 3002: not listening, SMB unmounted
./service.sh start

./service.sh disable
launchctl print-disabled system | grep thumbnail   # => true
./service.sh enable

# 재부팅 후
sudo reboot
# 로그인 화면에서도 서버가 떠 있는지 확인
./service.sh status
```

재부팅 자동 시작을 실제로 검증하려면 재부팅이 필요하다. 재부팅은 별도 승인 후 진행한다.

## 로그

```bash
tail -f ~/Library/Logs/thumbnail-extract-server/service.log
tail -f ~/Library/Logs/thumbnail-extract-server/service.error.log
```

- `run.sh`는 `[YYYY-MM-DD HH:MM:SS]` 타임스탬프와 함께 시작/종료를 남기고, 서버는 `SMB_MOUNT_*`, `SMB_REMOUNT_*`, `SMB_UMOUNT_*` 이벤트를 남긴다.
- SMB URL에는 비밀번호가 포함되므로 **로그에 출력하지 않는다.** `//host/share` 또는 `//***:***@host/share`만 기록한다.
- base64 이미지 본문은 로그에 남기지 않는다.
- launchd는 로그를 자동 로테이션하지 않는다. 필요하면 서비스 중지 후 파일을 비우거나 `newsyslog`를 추가한다.

## 롤백

```bash
./service.sh uninstall
# 필요하면 기존처럼 콘솔에서 수동 실행
./run.sh
```

`uninstall`은 plist를 제거하고 부팅 시 비활성화하며, 실행 중이었다면 SMB 마운트도 해제한다.
로그를 남기고 싶지 않으면 `--purge-logs`를 사용한다.

## 주의사항

- **SMB 비밀번호 노출**: 기존 `run.sh`에 평문 비밀번호가 있었고 git 히스토리(`b5798b0`)에도 남아 있다. 저장소를 공유/배포했다면 SMB 계정 비밀번호를 변경하는 것을 권장한다. 현재 비밀번호는 `smb.env`(git 제외, 600)에서만 읽는다.
- `run.sh`는 launchd의 최소 PATH를 고려해 `/opt/homebrew/bin`을 포함한 PATH를 직접 설정한다. 서버는 `mount_smbfs`/`umount`를 절대 경로로 호출한다.
- `launchd`가 SIGTERM을 보내면 node의 graceful shutdown 경로로 종료된다. `ExitTimeOut`은 30초. SMB 마운트 해제는 `service.sh stop`/`disable`/`uninstall`이 담당한다.
- `KeepAlive=true`이므로 `run.sh`가 비정상 종료하면 launchd가 10초 간격으로 재시작한다. 반복 실패 시 `service.error.log`와 `service.sh status`를 확인한다.
- 포트 3002 프로세스를 정리할 때 `killall node`를 사용하지 말 것. 다른 node 프로세스까지 종료된다.
- 서비스 중지/재시작은 운영 포트에 영향을 주므로 명시적 승인 후 수행한다.
