## v0.6.1 — 데이터 손실·보안·안정성 수정 (2026-12-24)

**값이 바뀌거나 사라지던 문제**
- 읽은 값을 그대로 다시 저장해도 같은 값이 되도록 수정: PostgreSQL 배열·JSON·`NaN`, MySQL JSON 의 큰 정수와 `BIT`, SQL Server 날짜·시간(없는 시간대 `Z` 가 붙어 저장이 실패하거나 값이 달라짐)과 15자리 넘는 `decimal`/`money`, SQLite 의 큰 정수, MongoDB 의 Int64·Double
- 콘솔에서 `BEGIN` 만 실행한 뒤 다른 화면에서 저장한 내용이 나중에 함께 사라지던 문제: 실행이 끝나면 열린 트랜잭션을 롤백하고 결과에 알림. `SET`·`USE` 가 다른 화면으로 새던 문제도 함께 수정
- 이미 지워진 행을 저장하면 "저장됨"으로 나오던 문제: 오류로 알리고 전체를 롤백
- MySQL 컬럼 수정이 COLLATE·COMMENT·ON UPDATE·생성식을 지우던 문제, 문자열 기본값이 따옴표 없이 나가던 문제
- MongoDB 에서 필드를 골라 조회한 문서를 저장하면 나머지 필드가 지워지던 문제
- 저장하지 않은 그리드 변경이 다른 탭을 열거나 행 폼을 저장할 때 사라지던 문제. 앱 안의 링크나 빠른 열기로 나갈 때도 확인
- 데스크톱 앱을 다시 시작하면 저장한 연결이 보이지 않던 문제(실행마다 포트가 바뀜)

**덤프·가져오기**
- 0.6.0 의 키 기준 내보내기·덤프가 일부 키 타입에서 행을 빠뜨리거나 두 번 넣던 문제: SQL Server `varchar`, MySQL `ENUM`, 실수형 키. 비교 순서와 정렬 순서가 같은 타입에만 쓰고 나머지는 OFFSET 으로 읽음
- 생성 컬럼이 있는 테이블의 덤프·복제·가져오기, 스키마와 뷰 의존 순서, 키가 없는 테이블의 페이지 순서
- 스크립트 실행이 트리거·프로시저 본문, MySQL `DELIMITER`·`#` 주석, SQL Server `GO` 를 이해하고, "Run statement" 도 같은 기준으로 문장을 나눔. mysqldump·pg_dump(`--inserts`) 출력의 부속 명령은 건너뜀
- 가져오기: 대소문자가 다른 컬럼 이름 연결, SQL Server 의 매개변수 한도

**보안**
- `x-bangdb-target` 을 다른 웹사이트가 쓸 수 없게 함(사용자 PC 를 거쳐 내부망 주소를 읽을 수 있었음)
- 요청 기록에 비밀번호와 연결 문자열을 남기지 않고, 연결 목록에서 연결 문자열의 비밀번호를 가림
- 데스크톱 창은 앱 화면만 열고, 외부 링크는 http(s)·mailto 만 기본 브라우저로 엶

**안정성**
- 잘못된 URL·대상 주소나 업로드 중 끊김으로 서버가 종료되던 문제, Redis 재시작 뒤 게이트웨이가 계속 실패하던 문제
- 연결 문자열을 쓰면 고른 데이터베이스가 무시되던 문제
- 오래 걸리는 조회·덤프·정비가 15초에 끊기던 문제(10분으로 늘림). SQL 콘솔에 취소 버튼 추가, PostgreSQL·MySQL·SQL Server 는 DB 쪽 실행도 취소
- 늦게 도착한 이전 조회 결과가 새 결과를 덮던 문제(MongoDB 문서 조회). 서버가 종료 신호를 받으면 DB 연결을 닫고 끝남

**그 밖에**
- PostgreSQL uuid·JSON·날짜, SQL Server xml 컬럼도 빠른 검색. 같은 이름의 컬럼이 둘인 결과를 모두 표시
- PostgreSQL·SQL Server 의 boolean/bit 를 행 폼에서 편집, SQL Server 바이너리 컬럼에 NULL 저장, Redis 바이너리 값은 읽기 전용
- 키보드로 목록 열기, 모달 초점 이동, Esc 는 맨 위 창만 닫음, 입력 글자를 끌어 선택하다 창이 닫히지 않음
- 새 REST 연결의 DB 목록에 없는 `main` 이 들어가던 문제, 기본 DB 의 "Hide" 가 동작하지 않던 문제

## v0.6.0 — 앱 아이콘, 한국어/영어 전환, 업데이트·버전 관리, 문의·후원, 빠른 이동, 테마, 성능 개선 (2026-11-21)

**앱 아이콘**
- 새 앱 아이콘: 하늘색→보라색 그라데이션 위에 흰 데이터베이스 원통과 편집 중인 표 카드 (BangDB 아이콘과 같은 둥근 타일, 다른 색·모양)
- 플랫폼별 변형을 한 원본(`scripts/icon.mjs`, `npm run icons`)에서 생성: 데스크톱 설치 파일용 1024px(`build/icon.png`), 웹·PWA(`icon.svg`, 192/512px, 전체 채움 maskable 512px), Apple 터치 아이콘 180px, 파비콘 32px, Android 런처·적응형 아이콘(`assets/`, 릴리즈 빌드에서 `@capacitor/assets` 로 생성)
- 사이드바와 정보 화면의 로고를 앱 아이콘으로, 스토어 캡처(영어·한국어)와 Google Play 기능 그래픽(`npm run feature-graphic`)도 새 아이콘으로 다시 생성

**정보 화면**
- 앱 소개 추가: 한 줄 소개, 앱 설명 두 문단, 주요 기능 8가지, 지원 데이터베이스 (영어·한국어)
- 스토어용 캡처 08번을 이 소개 화면(`08-about.png`)으로 교체, README 스크린샷은 영어 화면으로

**저장소 이전**
- 저장소가 `knoxxr/BangDB.Manager` 에서 `MinaryHub/BangDB.Manager` 로 옮겨짐: 업데이트 확인·자동 업데이트(electron-updater 배포 설정)·버전 기록·이슈 문의·릴리즈 노트 링크가 새 주소를 씀. 이전 버전 앱은 GitHub 의 이전 주소 리디렉션으로 계속 업데이트를 받음
- 릴리즈가 끝나면 MinaryHub 사이트에 바로 갱신을 요청(`SITE_DISPATCH_TOKEN` 이 있을 때)

**한국어 / English**
- 화면 전체(모든 페이지·대화상자·안내·오류 메시지)를 영어(기본)와 한국어로 전환: 사이드바의 언어 버튼, 정보 → 화면 → Language · 언어, Ctrl/⌘+K. 고른 언어는 기기에 저장되고, 저장하지 않은 편집 내용은 전환해도 유지
- 데스크톱 앱의 메뉴와 대화상자도 같은 언어로
- 한국어 문구는 한국어를 고를 때만 내려받음(약 60 KB), 다음 실행부터는 첫 화면부터 한국어
- 빠른 열기는 한국어 화면에서도 영어 단어("report", "update")로 찾을 수 있음
- 테스트가 모든 화면 문구의 한국어 번역과 자리표시자 일치를 확인
- 스크린샷을 `screenshots/en`, `screenshots/ko` 두 벌로 (MinaryHub 의 영어·한국어 페이지용)

**업데이트 · 버전 관리**
- 정보 → 업데이트: 모든 플랫폼에서 "지금 확인", 상태 표시(최신 / 받는 중 % / 설치 준비 / 오류), 자동 확인 켜기·끄기(기기에 저장)
- 데스크톱: 앱 화면이 electron-updater 와 연결(preload 브리지) — 받은 업데이트는 "지금 재시작" 바로, macOS·deb 는 새 버전 바에서 다운로드·건너뛰기. 자동 확인을 끄면 주기 확인과 자동 다운로드가 멈춤
- 새 버전으로 바뀐 뒤 첫 실행에 "새로운 점" 바
- 버전 기록 화면(정보 → Version history, 데스크톱 도움말 메뉴): 앱에 포함된 CHANGELOG 와 GitHub 릴리즈를 합쳐 버전별 노트·날짜·파일, 새 버전 받기와 이전 버전 다시 설치
- `npm run release -- <patch|minor|major|x.y.z> [--git]`: 버전 일괄 변경, CHANGELOG 의 Unreleased 를 버전·날짜로 확정, 커밋·태그
- 릴리즈 본문이 CHANGELOG 전체 대신 그 버전의 노트만 담도록 (`scripts/release-notes.mjs`)

**문의 · 후원**
- 앱에서 GitHub 이슈로 문의: 버그 신고 / 기능 요청 / 질문 — 제목·내용과 앱 버전·플랫폼·OS·서버 종류(주소·이름·데이터 제외)를 채운 새 이슈 화면을 엶 (정보 화면, Ctrl/⌘+K, 데스크톱 도움말 메뉴)
- GitHub 이슈 양식(버그·기능·질문)과 링크 설정
- GitHub Sponsors 후원: 정보 화면의 Sponsor 카드, 빠른 열기, 데스크톱 도움말 메뉴, 저장소 Sponsor 버튼(`.github/FUNDING.yml`)

**앱 등록**
- `screenshots/`: 데스크톱 1920×1080 10장, 휴대폰 1080×1920 6장, Google Play 기능 그래픽 1024×500 — 실제 서버와 데모 데이터로 촬영, `scripts/store-screenshots.mjs` 로 다시 만들 수 있음
- README 를 앱 소개(다운로드·기능·스크린샷·문의·후원·영문 요약) + 개발자 문서로 재구성, MinaryHub 등록 설정 `docs/minaryhub.json`

**수정**
- 휴대폰: SQL 콘솔 결과 표와 테이블 화면의 페이지 이동 줄이 화면보다 넓어져 오른쪽이 잘리던 문제
- 빠른 열기가 단어 중간에 흩어진 글자까지 맞춰 엉뚱한 항목("ord" → Sponsor development)을 보여 주던 문제
- "1 views", "1 DBs" 같은 단수·복수 표기

**기능 · 편의성**
- 빠른 열기 (Ctrl/⌘+K, 사이드바 "Quick open", 모바일은 상단 검색 아이콘): 현재 서버의 테이블·뷰, 저장된 서버, 페이지로 퍼지 검색 이동
- 테마 직접 선택: 시스템 / 라이트 / 다크 (사이드바 버튼, About → Appearance). 기기에 저장, 첫 화면 깜빡임 없음
- 테이블 데이터: 빠른 검색이 입력 중 자동 적용(0.4초 대기, 저장 안 한 변경이 있으면 Enter 필요), `/` 로 검색창 이동, Esc 로 지우기, 셀에 Tab 으로 포커스 후 Enter/F2 로 편집
- SQL 콘솔: 커서가 있는 문장만 실행 (Ctrl+Shift+Enter, "Run statement" 버튼 — 실행한 문장을 선택 표시), Tab/Shift+Tab 들여쓰기, 스키마 패널 검색(테이블·컬럼)과 새로고침
- 결과 표: 헤더 클릭 정렬(오름 → 내림 → 원래 순서), 숫자 오른쪽 정렬, NULL 구분 표시
- 테이블 목록: 검색 후 Enter 로 첫 결과 열기
- 서버 목록: 연결 복제 버튼
- About: 단축키 목록
- 화면 파일을 불러오지 못하면(업데이트 직후 등) 빈 화면 대신 "Reload" 안내

**성능**
- 첫 로딩 JS 401 KB → 257 KB (gzip 123 → 84 KB): 화면별 코드 분할, 서버 종류에 필요한 화면만 내려받음
- 요청 로그가 쌓일 때마다 모든 화면이 다시 그려지던 문제 수정 (스토어 구독을 연결 목록 / 로그로 분리)
- 데이터 탭: 페이지 이동·정렬 때 `COUNT(*)` 를 다시 실행하지 않음 (필터 변경·저장 때만). 늦게 도착한 이전 페이지 응답은 버림
- 테이블 목록: 테이블별 행 수 조회를 동시에 4개까지로 제한하고 도착하는 대로 표시 (테이블이 많을 때 서버·게이트웨이 풀 과부하 방지)
- 편집 그리드: 행 단위 메모이제이션 — 셀 하나를 고치거나 행을 선택해도 그 행만 다시 그림
- 결과 표: 처음 300행만 그리고 "Show more / Show all" (수만 행 결과에서도 화면이 멈추지 않음)
- 테이블 목록 캐시(1분, CREATE/DROP/ALTER/RENAME 실행 시 자동 무효화): SQL 콘솔 스키마 패널·빠른 열기가 매번 다시 조회하지 않음
- 전체 내보내기·SQL 덤프: rowid 나 기본 키가 있는 테이블은 키 기준으로 이어 읽기(`WHERE key > 마지막 값`) — OFFSET 처럼 앞 행들을 매번 다시 읽지 않아 페이지마다 비용이 같음. PostgreSQL 25만 행 기준 5.4초 → 1.2초, 테이블이 클수록 차이가 커짐. 복합 키 지원, 키가 없거나 NULL·바이너리이거나 DB 가 키 조건을 거부하면 OFFSET 으로 이어서 읽음
- 테이블 목록 행 수: PostgreSQL·MySQL·SQL Server 는 통계(`pg_class.reltuples`, `information_schema.TABLES`, `sys.partitions`)에서 한 번의 조회로 추정값을 가져오고, 10만 행 이상 테이블은 `≈ 250K rows` 처럼 추정값만 표시 (클릭하면 정확히 셈). 그보다 작거나 통계가 없는 테이블은 지금처럼 정확히 셈
- 같은 COUNT 가 동시에 요청되면 한 번만 실행 (테이블을 열 때 헤더와 데이터 탭이 같은 COUNT 를 두 번 보내던 문제)

## v0.5.0 — English UI

- The whole interface (web, desktop menus and dialogs, update prompts, gateway error messages) is now in English.

## v0.4.0 — 자동 업데이트, UI 디자인 개선

**자동 업데이트**
- Windows 설치판과 Linux AppImage: electron-updater 로 GitHub 릴리즈에서 새 버전을 내려받아 재시작 시 설치 (도움말 → 업데이트 확인)
- macOS dmg, Linux deb: 새 버전 알림과 다운로드 페이지 열기, 버전 건너뛰기
- 웹/PWA: 새 빌드를 한 시간마다·앱이 다시 보일 때 확인하고 "새로고침" 바 표시
- Android: 하루 한 번 최신 릴리즈를 확인해 APK 다운로드 바 표시
- 릴리즈에 `latest*.yml` 과 블록맵 첨부. `BANGDB_MANAGER_NO_UPDATE=1` 로 끌 수 있음

**UI 디자인 개선**

- 디자인 토큰 재정의: 더 깊은 남색 다크 테마와 또렷한 라이트 테마, 포커스 링, 그림자·반경 체계, 네이티브 컨트롤 색 동기화(`color-scheme`)
- 타이포그래피: Pretendard/Inter 우선 글꼴 스택, 제목 크기·자간, 숫자 고정폭
- 버튼 위계: 그라데이션 기본 버튼, 보조·고스트·위험 버튼, 아이콘 버튼; 입력 필드 포커스 링과 커스텀 셀렉트 화살표
- 내비게이션: 데스크톱 사이드바에 로고 마크와 현재 서버 카드(종류 아이콘, 클릭하면 서버 목록), 모바일 하단 탭의 활성 표시
- 상단 바를 반투명 고정 헤더로, 모달은 모바일에서 바텀 시트(손잡이·닫기 버튼·애니메이션), 토스트는 아이콘과 같은 메시지 묶기
- 서버 목록: 종류별 색상 모노그램, 실시간 접속 상태 점(확인 중/연결됨/안 됨), 태그, 아이콘 편집·삭제, 빈 상태 안내와 종류별 가이드 카드
- 테이블 목록: 삭제·새로고침을 아이콘 버튼으로, 항목에 이동 화살표, 통계 타일·그리드·칩·세그먼트 버튼 다듬기
- 수정: 서버 종류를 Go → REST 로 바꿀 때 기본 DB 이름이 `main` 으로 남던 문제

## v0.3.0 — Windows / Linux / macOS 데스크톱 앱, 주요 데이터베이스 지원

**데스크톱 앱 (Electron)**
- 설치 파일: Windows `…-windows-x64-setup.exe`(NSIS), Linux `…-linux-x86_64.AppImage` / `…-linux-amd64.deb`, macOS `…-macos-arm64.dmg`. 서명은 없습니다(SmartScreen/Gatekeeper 경고 시 수동 허용).
- 프록시와 DB 게이트웨이(PostgreSQL·MySQL·SQL Server·SQLite·MongoDB·Redis 드라이버 포함)를 내장. REST 서버는 CORS 없이 연결되고(데스크톱에서 만든 REST 연결은 "프록시 경유" 기본), 게이트웨이 DB 는 주소를 비워 둔 채 바로 연결. 토큰은 실행마다 자동 생성되어 앱 창에 주입.
- 메뉴 **서버 → 휴대폰 접속 허용**: 앱이 `http://<PC IP>:8080` 에서 같은 UI 를 제공해 같은 네트워크의 휴대폰이 설치 없이 브라우저로 사용(홈 화면에 추가 가능). 주소·토큰 보기/복사 메뉴.
- 프록시 서버 코드를 `proxy/lib.mjs` 로 분리해 CLI(`npm run proxy`)와 데스크톱 앱이 공유.

**주요 데이터베이스 지원 (DB 게이트웨이)**

PostgreSQL, MySQL/MariaDB, SQL Server, SQLite, MongoDB, Redis 에 접속해 관리할 수 있습니다. 브라우저·휴대폰은 이 DB 들에 직접 접속할 수 없어서, 앱을 서비스하는 서버(`npm run dev`, `proxy/server.mjs`, Docker)에 **DB 게이트웨이**(`/gw/*`)를 넣었습니다.

- **관계형 DB**: BangDB (Go) 와 같은 그리드 편집(기본 키 기준, 없으면 SQLite `rowid` / PostgreSQL `ctid`), 테이블 만들기(DB 별 타입·자동 증가·정렬 규칙), 컬럼 추가·이름 변경·삭제, **컬럼 타입·NOT NULL·DEFAULT 수정**(PostgreSQL·MySQL·SQL Server), 인덱스, 뷰(CREATE OR REPLACE / CREATE OR ALTER), 테이블 복제, 가져오기·내보내기, SQL 콘솔(DB 별 예제, EXPLAIN / EXPLAIN ANALYZE / EXPLAIN QUERY PLAN)
- **서버 화면**: 데이터베이스 목록·크기, DB 만들기·삭제, 서버 통계, 유지 보수(PostgreSQL VACUUM/ANALYZE/REINDEX, MySQL ANALYZE/CHECK/OPTIMIZE TABLE, SQL Server sp_updatestats/DBCC CHECKDB, SQLite integrity_check/VACUUM), DB 별 덤프·복원(외래 키 순서, PostgreSQL 시퀀스 재설정, SQL Server IDENTITY_INSERT)
- **MongoDB**: DB·컬렉션 관리(일반·capped·시계열, $jsonSchema 검증), 문서 조회(필터·정렬·필드 선택·페이지)·편집·추가·삭제(Extended JSON 으로 ObjectId·날짜 보존), 집계 파이프라인, 인덱스(unique·sparse·TTL), 표본 스키마, 가져오기·내보내기, DB 명령
- **Redis**: DB 0~15 선택, 키 검색(SCAN·패턴·타입), string/hash/list/set/zset/stream 편집기, TTL·이름 변경·삭제, 새 키, 명령 콘솔(히스토리), INFO
- 연결 편집: 호스트·포트·계정 또는 연결 문자열, TLS(기본 인증서 검증, 자체 서명용 "검증 안 함" 옵션), 게이트웨이 주소·토큰
- 게이트웨이 보안: `GATEWAY_TOKEN` 이 없으면 이 PC 의 같은 주소에서 연 앱만 허용(기본 닫힘), 토큰은 상수 시간 비교, `GATEWAY_ALLOWED_HOSTS` 로 접속 대상 제한, SQLite 는 `SQLITE_ROOT` 밖(심볼릭 링크 포함)·ATTACH·VACUUM INTO 거부. `GATEWAY_MAX_BODY`. 릴리즈 zip 과 Docker 이미지에 드라이버 포함, Node.js 22.13+ 필요
- 수정: 테이블을 옮겨 다닐 때 이전 테이블의 키로 조회가 한 번 실행되던 문제

## 미출시 — BangDB (Go) 관리 화면 개편

BangDB (Go) 연결의 화면을 새로 만들었습니다. HTTP API 로 쓸 수 있는 SQL 기능을 모두 화면에서 다룹니다.

- **데이터 그리드**: 셀을 눌러 바로 수정(Enter 다음 행, Tab 다음 칸, Esc 취소), 행 추가·여러 행 삭제, 변경을 모아 한 트랜잭션으로 저장(Ctrl+S, 실패하면 전부 롤백). 숨은 `rowid` 로 행을 식별하므로 기본 키가 없는 테이블, 복합 키, 인메모리·시계열 테이블도 편집됩니다. 정렬, 페이지 이동, 빠른 검색, WHERE 필터. 뷰는 읽기 전용
- **행 폼**: 컬럼 타입별 입력(정수·실수·BOOLEAN 선택·JSON 정렬/검증·BLOB 파일), 기본값/NULL 선택, 행 복제
- **구조**: 컬럼 추가(ALTER TABLE ADD COLUMN, NOT NULL+DEFAULT, COLLATE, UNIQUE 인덱스 동시 생성)·이름 변경·삭제, 테이블 이름 변경·복제·모든 행 삭제·DROP, ANALYZE, 테이블 제약 표시
- **테이블 만들기**: 컬럼별 PRIMARY KEY(복합)·AUTOINCREMENT·NOT NULL·UNIQUE·DEFAULT·COLLATE·CHECK·외래 키(ON DELETE), 테이블 UNIQUE/CHECK, `USING memory`(persist)·`USING timeseries`(time_column, time_unit, retention, block_rows), SQL 미리보기와 직접 편집
- **인덱스**: 컬럼 순서를 골라 (UNIQUE) 인덱스 생성, 삭제, ANALYZE 통계 표시
- **뷰**: 만들기·수정(DROP+CREATE 를 한 트랜잭션으로)·삭제, 미리보기
- **가져오기·내보내기**: CSV/TSV/JSON/JSONL 가져오기(미리보기, 없는 컬럼 제외, INSERT / OR IGNORE / OR REPLACE, 200행 묶음), CSV/JSON/JSONL/SQL 로 전체 또는 조건부 내보내기
- **서버 개요**: 통계 카드(캐시 적중률, WAL, 커밋, API 카운터), VACUUM, ANALYZE, 전체 SQL 덤프(외래 키 순서), SQL 스크립트 실행·복원(BangDB/SQLite 덤프)
- **SQL 콘솔**: 스키마 브라우저, BangDB 기능별 예제 SQL, EXPLAIN / EXPLAIN ANALYZE, 매개변수(`?`, `:name`), 선택 영역만 실행, 결과 CSV/JSON 저장
- 서버 오류 메시지(`{"error"}`)를 그대로 표시, `http://` 없이 입력한 서버 주소 자동 보정

## v0.2.0 — BangDB (Go) 지원

[knoxxr/bangdb](https://github.com/knoxxr/bangdb)(Go 임베디드 관계형 DB)를 관리할 수 있습니다. 서버를 `bangdb -http :18081 -password <pw> app.db` 로 실행하면(`http-api` 브랜치의 JSON HTTP API) 브라우저·스마트폰에서 프록시 없이 직접 연결됩니다.

- 서버 연결에 **종류** 선택 추가: BangDB (Go) HTTP API(기본) / BangDB 2.0 REST
- Go 서버: 테이블 생성 컬럼 빌더(타입·PK·NOT NULL·UNIQUE·DEFAULT, SQL 직접 편집), 행 입력(INSERT), 행 수정/삭제(기본 키 기준 UPDATE/DELETE), 키 조회/삭제, 인덱스 목록·CREATE/DROP INDEX, 테이블 정보(컬럼·PK·정의 SQL), SQL 콘솔, 서버 상태(/v1/stats), 대량 가져오기(INSERT)
- 결과가 서버 행 수 제한으로 잘리면 표시
- 첨부 파일은 v0.1.0 과 같은 구성(웹 번들 zip, Android 디버그 APK)

## v0.1.0 — 첫 릴리즈

BangDB 데이터베이스·테이블 관리용 크로스플랫폼 앱 (웹 / PWA / Android).

**첨부 파일**
- `bangdb-manager-web-v0.1.0.zip` — 웹 빌드 + CORS 프록시. 압축 해제 후 `BANGDB_URL=http://<BangDB 주소>:18080 node proxy/server.mjs` 실행, 브라우저에서 `http://localhost:8080` 접속 (Node.js 20+ 필요). 스마트폰은 같은 네트워크에서 `http://<PC IP>:8080` 으로 접속해 홈 화면에 추가하면 됩니다.
- `bangdb-manager-v0.1.0-android-debug.apk` — Android 디버그 빌드. 설치 시 "알 수 없는 출처" 허용 필요. 네이티브 HTTP 로 BangDB 에 직접 연결하므로 프록시가 필요 없습니다.

**기능**
- 서버 연결 여러 개 저장, 인증 4가지(없음 / API 키 헤더 / 로그인 토큰 / HTTP Basic), 연결 테스트
- DB 생성·DROP·등록, 서버 상태 조회
- 테이블 목록·생성(WIDE/NORMAL, 키 옵션)·삭제
- 테이블 상세: 행 수, SQL 조회(표/JSON), 행 터치로 수정·삭제, JSON/CSV 내보내기, JSON/JSONL 대량 가져오기, 문서 입력, 키 조회/삭제, 인덱스 추가/삭제
- SQL 콘솔(히스토리), REST 콘솔(요청 기록)
- 모바일 하단 탭 / 데스크톱 사이드바, 다크·라이트 테마, 오프라인 캐시(PWA)

**알려진 제한**
- BangDB 공식 문서로 확인된 REST 경로는 테이블 목록/생성, 행 수, 인덱스 추가, 문서 입력, SQL 질의입니다. 나머지(테이블 삭제, 키 조회·삭제, DB 생성·삭제, 로그인, 서버 상태)는 추정 경로이며 서버 연결 편집 → 고급에서 수정할 수 있습니다.
- iOS 는 소스에서 `npm run cap:ios` 로 Xcode 프로젝트를 생성해 빌드해야 합니다.
