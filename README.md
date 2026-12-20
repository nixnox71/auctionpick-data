# auctionpick-data — 경매픽 물건 목록 (하루 1회 수집)

경매픽 앱이 읽는 **물건 목록 JSON**입니다. 앱은 법원경매정보·온비드를 직접 부르지 않고
이 저장소의 `data/*.json` 두 장만 받습니다.

| 파일 | 내용 |
|---|---|
| `data/court-auctions.json` | 법원경매 매각공고 물건 (법원경매정보) |
| `data/onbid-auctions.json` | 온비드 공매 물건 (공공데이터포털 Open API) |
| `data/index.json` | 마지막 수집 결과 요약(건수·묶음 수·상세 수집 건수·오류) |

### v1.2.1부터 바뀐 것

- **전유면적을 정확히**: 예전에는 상세내역에서 가장 큰 `㎡` 숫자를 뽑아 아파트 단지 전체 층면적(`663.02㎡`·`1,401.28㎡`)을 전유면적으로 썪었습니다. 이제 층별 면적을 먼저 걸러 내고 **전유(또는 구조 이름이 붙은 건물) 면적**을 `buildingAreaSqm`·`buildingAreaText`에, **대지권·토지**를 `landAreaSqm`·`landAreaText`에 따로 저장합니다.
- **물건 상세 필드**: 공고 상세의 `structure`, `areaLines`(층별 내역), `detailText`(상세내역 전문), `remarks`(물건비고)에 더해, 물건 상세 API로 `demandDeadline`(배당·배분요구종기), `decisionDate`(매각결정기일), `tenantNotes`(인수권리), `priorRightNote`(말소기준권리), `schedule`(매각기일 내역), `appraisalNote`(감정평가 요항) 등을 채웁니다. 물건 상세 API는 요청 간격(2.6초)을 지켜야 해서 `--detail-limit`·`--detail-per-notice` 예산 안에서만 부릅니다(나머지는 공고 상세에서 뽑은 면적·구조·비고만).
- **온비드**: `evictionResponsibility`(명도책임), `demandDeadline`(배분요구종기), `bidMethod`(입찰방식), `contactOrg`, `statusText`, `bidStartDate`, `buildingAreaSqm`·`landAreaSqm`을 함께 저장합니다.
- **국토교통부 실거래가**(선택): `MOLIT_SERVICE_KEY` 환경변수가 있으면 `server/molit.mjs`가 아파트·연립다세대·오피스텔 매매 실거래를 받아 전유면적이 비슷한(±12%) 최근 거래 평균을 `estimatedMarketWon`·`estimatedMarketNote`로 붙입니다. 키가 없으면 이 단계는 조용히 건너뜁니다.

### v1.3.2 / v1.4.0 동기화 (2026-12-20)

- **고유 id 충돌 해소**: 한 사건에 여러 필지·호실이 딸린 법원경매 줄은 예전에 `court:법원:사건번호:회차` id가 겹쳐 7,467줄 중 고유 id가 4,347개뿐이었습니다. 이제 `courtRowId()`가 줄마다 다른 내용(이름·주소·면적)의 해시와 순번을 붙여 겹치지 않는 id를 만듭니다(`court:…:회차:순번:해시`). `data/court-auctions.json`도 7,467줄 모두 고유 id로 맞췄습니다(나머지 필드는 그대로).
- **HTML 정리**: `stripHtml()`이 `</br>`·`<br />`와 `&amp;apos;`·`&lt;` 같은 이중 이스케이프 엔티티를 풉니다. id 984건·감정평가 요항 61건에 남아 있던 HTML이 정리됐습니다.
- `.github/workflows/daily-auctions.yml`을 `server/workflow/daily-auctions.yml`(MOLIT·상세 수집 옵션 포함)과 같게 맞췄습니다.
- 테스트: `node --test server/test/collect.test.mjs` — 23개 통과.

## 왜 중간 저장소를 두나

- **법원경매정보는 공식 Open API가 없습니다.** 화면이 쓰는 내부 JSON 주소를 저속으로 불러야 하는데,
  앱이 조건을 바꿀 때마다 부르면 **IP가 약 1시간 차단**됩니다(응답은 200이지만 `ipcheck: false`).
- 온비드 Open API는 **하루 호출 한도**가 있어 설치한 사람 수만큼 나눠 쓰게 됩니다.
- 그래서 GitHub Actions가 하루 한 번, 요청 사이 2.5초씩 쉬며 모아 두고 앱은 결과만 읽습니다.

## 1단계 — 저장소 만들기 (5분)

1. GitHub에서 새 저장소를 만듭니다.
   - 이름: `auctionpick-data`
   - 공개(Public) — 무료 계정에서 Pages를 쓰려면 공개여야 합니다.
2. 이 폴더의 파일을 그대로 올립니다.
   - `data/` 폴더와 그 안의 JSON 3개
   - `server/fetch-auctions.mjs`
   - `README.md`
3. 워크플로 파일을 만듭니다(웹 화면에서는 점(.)으로 시작하는 폴더를 끌어올릴 수 없습니다).
   - `Add file` → `Create new file`
   - 파일 이름에 `.github/workflows/daily-auctions.yml`을 그대로 입력
   - `server/workflow/daily-auctions.yml` 내용을 붙여 넣고 커밋

## 2단계 — 인증키를 Secret에 넣기

1. 저장소 → `Settings` → `Secrets and variables` → `Actions` → `New repository secret`
2. 이름 `ONBID_SERVICE_KEY`, 값은 공공데이터포털에서 받은 **일반인증키(Decoding)**.
   - 키가 없어도 법원경매 수집은 그대로 돕니다(온비드만 비게 됩니다).
3. (선택) 이름 `MOLIT_SERVICE_KEY` — 국토교통부 아파트·연립다세대·오피스텔 매매 실거래가 API 키.
   - 있으면 `estimatedMarketWon` 예상 시세가 붙고, 없으면 감정가만 남습니다.

## 3단계 — Pages 켜기

1. 저장소 → `Settings` → `Pages`
2. `Build and deployment` → `Source`를 **GitHub Actions**로 선택

## 4단계 — 한 번 돌려 보기

1. 저장소 → `Actions` → `경매픽 물건 수집 (하루 1회)` → `Run workflow`
2. 3~6분 뒤 `data/index.json`의 `generatedAt`이 갱신되고, Pages 주소가 나옵니다.
   - 주소 예: `https://내계정.github.io/auctionpick-data`
3. 경매픽 앱 → 설정 → **수집 서버 주소**에 그 주소를 넣고 `저장하고 새로 고침`.

## 알아 둘 것

- 수집은 **하루 한 번**입니다. 경매·공매는 주식 단타가 아니므로 실시간일 필요가 없습니다.
  입찰 직전에는 법원경매정보 원문과 매각물건명세서를 다시 확인하세요.
- 차단(`ipcheck: false`)이 오면 스크립트는 **즉시 멈추고** 그때까지 모은 것만 남깁니다.
  다음 날 실행에서 이어집니다. 스크립트는 요청 간격을 1.2초 밑으로 낮추지 않습니다.
- 수집 범위는 `--months`(기본 이번 달·다음 달), `--all-courts`, `--max-notices`로 조절합니다.
- 물건 상세 API 호출은 `--detail-limit`(전체 상한) · `--detail-per-notice`(공고당 상한)로 조절합니다. 둘 다 0이면 상세 API를 부르지 않습니다.
- `server/molit-regions.json`은 법정동 시군구 코드표(2026-10-25 기준)입니다. 시군구가 바뀌면 이 파일만 갱신하면 됩니다.
- 테스트: `node --test server/test/`
- 이 저장소의 JSON은 법원경매정보·온비드가 공개한 정보를 그대로 옮긴 것입니다.
  정정·취하·연기로 실제와 다를 수 있습니다.
