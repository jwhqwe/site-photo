# 현장 사진 앱 — 작업 규칙

건설 현장 사진·영상에 도면 위치(핀), 찍은 부재, 방향, 이슈를 붙여 정리하는 1인용 웹앱(PWA)이다. 아이폰 Safari에서 홈 화면에 추가해 쓴다.

## 지켜야 할 것
- 공개 저장소다. 앱 코드만 둔다. 도면(PDF·이미지·도면 패키지 .json), 현장 사진·영상, 내보내기·백업 ZIP, 현장·회사 이름은 커밋하지 않는다.
- 데이터는 폰 안 IndexedDB에만 저장한다. 서버로 보내는 코드, 외부 분석·광고 스크립트를 넣지 않는다.
  - 단 하나의 예외: "AI로 다듬기"(`js/ai.js`). 사용자가 그 버튼을 누를 때만, 그 글(메모 또는 보낼 글과 위치 한 줄)을 사용자 본인의 Claude API 키로 `api.anthropic.com`에 보낸다(2026-11-16 회사 확인: 글만 가능). 사진·도면·현장/회사 이름은 보내지 않는다. 키는 폰 설정에만 두고 백업·저장소에 넣지 않는다. 자동으로 보내는 코드는 넣지 않는다.
- 인터넷 없이 동작해야 한다(서비스 워커 sw.js).

## 구조
- 배포: `gh-pages` 브랜치 루트를 GitHub Pages가 그대로 서빙한다. 빌드 단계는 없다.
- `index.html`, `app.css`, `js/main.js`(화면·흐름), `js/plan.js`(도면 보기·확대 시 PDF 벡터 재렌더링), `js/camera.js`(앱 카메라·기본 카메라·나침반), `js/db.js`(IndexedDB), `js/util.js`(이름 규칙·CSV·ZIP), `js/ui.js`(대화상자), `js/ai.js`(AI로 다듬기), `js/roomedit.js`(실 고치기: 실 경계 다각형을 도면 위에서 직접 고침, 폰에 저장되고 도면 파일을 다시 넣어도 유지), `js/ledger.js`(사진대지 엑셀·PDF), `js/sheets.js`(도면함: 폰에 넣은 PDF·DWG 도면을 컴퓨터처럼 폴더로 정리·보기, PDF를 폴더째 담은 ZIP 넣기), `js/dwg.js`·`js/dwg-worker.js`(DWG를 폰 안에서 읽어 시트별로 그리기), `vendor/`(pdf.js 3.11.174, DWG 읽기용 libredwg-web 0.9.10 — GPL-3.0, 서비스 워커가 따로 캐시).
- 코드를 바꾸면 `sw.js`의 `VERSION` 값을 바꿔야 폰에 새 버전이 들어간다.
- 도면은 앱의 "도면 파일 가져오기"로 폰에서 넣는 패키지(format `fieldphoto-drawings`)에서 온다.

## 확인 방법
- 로컬 HTTP 서버 + 폰 크기(390×844) Chromium, `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream`로 촬영 → 위치 → 저장 → 날짜별 → 이슈 조치 → 내보내기 → 백업·복원을 확인한다.
- 실제 카메라 화질, 렌즈 전환, 나침반은 폰에서만 확인할 수 있다.
