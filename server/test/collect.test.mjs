import test from 'node:test';
import assert from 'node:assert/strict';

import {
  guessCategory,
  stripUnits,
  addressCore,
  groupItems,
  onbidItem,
  bidDateOf,
  courtDate,
  toWon,
  stripHtml,
  shortHash,
  courtRowId,
  isFailedAuctionResult,
  parseFailCount,
  estimateFailCount,
  courtFailCount,
} from '../fetch-auctions.mjs';

test('상가 호실 이름은 상가로 본다 (온비드가 아파트로 분류해도)', () => {
  assert.equal(guessCategory('(유)갈현상가 제8층 제816호', '주거용건물', '아파트'), 'COMMERCIAL');
  assert.equal(guessCategory('서울 노원구 상계동 ○○아파트 101동 1001호', '주거용건물', '아파트'), 'APARTMENT');
  assert.equal(guessCategory('경기도 평택시 장당동 483-6 201호 근린생활시설', '상가용및업무용건물', '근린생활시설'), 'COMMERCIAL');
  assert.equal(guessCategory('경기 양평군 용문면 산 12-3', '토지', '임야'), 'LAND');
  assert.equal(guessCategory('서울 강서구 화곡동 1050 ○○오피스텔 1203호', '용도복합용건물', '오피스텔'), 'OFFICETEL');
  assert.equal(guessCategory('고양시 일산동구 식사동 1500 상가주택', '주거용건물', '단독주택'), 'VILLA');
});

test('호실 번호를 떼고 같은 건물을 찾는다', () => {
  assert.equal(stripUnits('서울 송파구 문정동 136 ○○프라자 제8층 제816호'), '서울 송파구 문정동 136 ○○프라자');
  assert.equal(stripUnits('경기도 평택시 장당동 483-6 201호 근린생활시설'), '경기도 평택시 장당동 483-6 근린생활시설');
  assert.equal(stripUnits('부산 해운대구 우동 100 △△상가 지하1층 제B101호'), '부산 해운대구 우동 100 △△상가');
  assert.equal(addressCore({ address: '서울 송파구 문정동 136', name: '○○프라자 816호' }), '서울 송파구 문정동 136');
});

test('같은 주소의 호실은 한 묶음, 다른 건물은 따로', () => {
  const items = [
    { id: '1', name: '○○프라자 816호', address: '서울 송파구 문정동 136', minimumBidWon: 256000000, saleKind: 'COURT', category: 'COMMERCIAL' },
    { id: '2', name: '○○프라자 817호', address: '서울 송파구 문정동 136', minimumBidWon: 240000000, saleKind: 'COURT', category: 'COMMERCIAL' },
    { id: '3', name: '△△빌딩 201호', address: '서울 송파구 문정동 137', minimumBidWon: 100000000, saleKind: 'COURT', category: 'COMMERCIAL' },
  ];
  const groups = groupItems(items);
  assert.equal(groups.length, 2);
  const mall = groups.find((g) => g.count === 2);
  assert.equal(mall.minBidWon, 240000000);
  assert.equal(mall.maxBidWon, 256000000);
});

test('법원경매와 공매는 같은 주소라도 섞지 않는다', () => {
  const groups = groupItems([
    { name: '○○프라자 101호', address: '서울 송파구 문정동 136', minimumBidWon: 1, saleKind: 'COURT', category: 'COMMERCIAL' },
    { name: '○○프라자 102호', address: '서울 송파구 문정동 136', minimumBidWon: 2, saleKind: 'ONBID', category: 'COMMERCIAL' },
  ]);
  assert.equal(groups.length, 2);
});

test('이름이 짧은 동산은 서로 묶지 않는다', () => {
  const groups = groupItems([
    { id: '1', name: '반지', address: '반지', minimumBidWon: 100, saleKind: 'ONBID', category: 'VEHICLE' },
    { id: '2', name: '반지', address: '반지', minimumBidWon: 200, saleKind: 'ONBID', category: 'VEHICLE' },
  ]);
  assert.equal(groups.length, 2);
});

test('온비드 한 줄을 앱이 읽는 모양으로 바꾼다', () => {
  const row = {
    onbidCltrno: 1573873,
    cltrMngNo: '2022-0100-002855',
    pbctCdtnNo: 3912726,
    onbidPbancNo: 662306,
    pbctNo: 9621163,
    prptDivNm: '기타일반재산',
    cltrUsgMclsCtgrNm: '상가용및업무용건물',
    cltrUsgSclsCtgrNm: '근린생활시설',
    onbidCltrNm: '경기도 평택시 장당동 483-6 201호 근린생활시설',
    pvctTrgtYn: 'N',
    cltrBidEndDt: '202612241600',
    apslEvlAmt: 256000000,
    lowstBidPrcIndctCont: '230400000',
    usbdNft: 1,
    lctnSdnm: '경기도',
    lctnSggnm: '평택시',
    lctnEmdNm: '장당동',
    bldSqms: '120.5',
  };
  const item = onbidItem(row, false);
  assert.equal(item.id, '2022-0100-002855#3912726');
  assert.equal(item.caseNo, '2022-0100-002855');
  assert.equal(item.category, 'COMMERCIAL');
  assert.equal(item.appraisalWon, 256000000);
  assert.equal(item.minimumBidWon, 230400000);
  assert.equal(item.failCount, 1);
  assert.equal(item.bidDate, '2026-12-24 16:00');
  assert.equal(item.address, '경기도 평택시 장당동');
  assert.equal(item.region, '경기도 평택시');
  assert.match(item.areaText, /건물 120\.5㎡/);
  assert.match(item.detailUrl, /onbidCltrno=1573873/);
});

test('값이 없는 온비드 줄은 버린다', () => {
  assert.equal(onbidItem({ onbidCltrNm: '빈 물건', apslEvlAmt: 0, lowstBidPrcIndctCont: '0' }, false), null);
});

test('동산은 이름과 상관없이 차량·동산으로 둔다', () => {
  const item = onbidItem(
    { onbidCltrNm: '노트북 외 2점', apslEvlAmt: 1000000, lowstBidPrcIndctCont: '800000', onbidCltrno: 1, onbidPbancNo: 2, pbctNo: 3, pbctCdtnNo: 4 },
    true,
  );
  assert.equal(item.category, 'VEHICLE');
});

test('매각기일과 시각을 사람이 읽는 모양으로', () => {
  assert.equal(courtDate('2026.12.22'), '2026-12-22');
  assert.equal(courtDate('20261222'), '2026-12-22');
  assert.equal(courtDate('29991230'), '');
  assert.equal(bidDateOf({ dspslDxdyYmd: '2026.12.22', fstDspslHm: '1000' }), '2026-12-22 10:00');
  assert.equal(bidDateOf({ bidBgngYmd: '20261201', bidEndYmd: '20261210' }), '2026-12-01 ~ 2026-12-10');
  assert.equal(bidDateOf({}), '');
});

test('금액 문자열을 원 단위 숫자로', () => {
  assert.equal(toWon('256,000,000'), 256000000);
  assert.equal(toWon(''), 0);
  assert.equal(toWon(null), 0);
  assert.equal(toWon('1,234원'), 1234);
});

test('HTML 줄바꿈 태그와 이중 이스케이프된 엔티티를 풀어 낸다 (v1.3.2)', () => {
  assert.equal(stripHtml('2025타경1<br />2026타경2<br />(중복)'), '2025타경1 2026타경2 (중복)');
  assert.equal(stripHtml('2025타경1</br>2026타경2</br>(중복)'), '2025타경1 2026타경2 (중복)');
  assert.equal(stripHtml('&amp;apos;사당초등학교&amp;apos; &lt;가축분뇨&gt;'), "'사당초등학교' <가축분뇨>");
});

test('한 사건에 딸린 여러 필지·호실은 서로 다른 id 를 받는다 (v1.3.2)', () => {
  const first = courtRowId('B000210', '2025타경1', 1, 1, '202호');
  const second = courtRowId('B000210', '2025타경1', 1, 2, '203호');
  assert.notEqual(first, second);
  assert.ok(first.startsWith('court:B000210:2025타경1:1:1:'));
  // 같은 줄이면 수집할 때마다 같은 id 가 나온다.
  assert.equal(courtRowId('B000210', '2025타경1', 1, 1, '202호'), first);
  assert.ok(shortHash('').length > 0);
});

// ---- v1.2.1 추가: 전유면적 추출 · 상세 필드 · 실거래가 ----

import { parseAreaDetail, hmText } from '../fetch-auctions.mjs';
import {
  lawdCodesOf,
  parseMolitResponse,
  estimateFromTrades,
  extractDong,
  extractBuildingName,
  applyMolitEstimates,
} from '../molit.mjs';

test('상세내역에서 단지 전체 층면적이 아니라 전유면적을 고른다', () => {
  const daechi = '서울특별시 강남구 대치동 1016-3 대치동삼성3차아파트 302동 1층101호 <br />[상세내역]<br /> 철근콘크리트조 경사지붕 8층 지하1층 663.02㎡ 1층 330.46㎡ 2층 312.26㎡ 3층 312.26㎡ 4층 310.44㎡ 5층 310.44㎡ 6층 310.44㎡ 7층 278.76㎡ 8층 191.82㎡ 철근콘크리트조 144.09㎡';
  const area = parseAreaDetail(daechi);
  assert.equal(area.buildingAreaSqm, 144.09);
  assert.equal(area.areaText, '전유 144.09㎡');
  assert.equal(area.structure, '철근콘크리트조 경사지붕');
  assert.equal(area.floorAreas.length, 9);
  assert.equal(area.floorAreas[0].label, '지하1층');
  assert.ok(area.areaLines.includes('전유 144.09㎡'));
});

test('옥탑·계단실 면적은 전유에서 빠지고 제시외는 따로 적는다', () => {
  const villa = '서울특별시 관악구 신림동 1666-27 1동 2층201호 <br />[상세내역]<br /> 철근콘크리트구조 (철근)콘크리트지붕 5층 다세대주택 1층 18.48㎡(계단실) 2층 104.14㎡(다세대주택) 3층 104.14㎡(다세대주택) 4층 83.79㎡(다세대주택) 5층 70.05㎡(다세대주택) 옥탑1층 11.76㎡(계단실,연면적제외) 철근콘크리트구조 46.19㎡';
  const area = parseAreaDetail(villa);
  assert.equal(area.buildingAreaSqm, 46.19);
  assert.equal(area.areaText, '전유 46.19㎡');
  assert.equal(area.floorAreas.length, 6);
});

test('땅(임야)은 지분 면적을 토지면적으로 따로 적는다', () => {
  const land = '서울특별시 서초구 원지동 산114 <br />[상세내역]<br /> 임야 106909㎡ (갑구 17번 정춘화 지분 106909분의 661.16 전부)';
  const area = parseAreaDetail(land);
  assert.equal(area.landAreaSqm, 661.16);
  assert.equal(area.areaText, '임야 지분 661.16㎡');
  assert.equal(area.buildingAreaSqm, null);
});

test('전유 표기가 없는 단독주택은 층별 면적을 합쳐 건물 면적으로 보여 준다', () => {
  const house = '서울특별시 관악구 신림동 724-27 <br />[상세내역]<br /> 벽돌조 슬래브지붕 위기와2층 주택 1층 47.93㎡ 2층 45.05㎡ 지하1층 23.14㎡ (지하는 지하실)';
  const area = parseAreaDetail(house);
  assert.equal(area.buildingAreaSqm, 116.12);
  assert.equal(area.areaText, '건물 116.12㎡');
});

test('면적이 없는 줄은 빈 결과를 돌려준다', () => {
  const area = parseAreaDetail('주소만 있는 줄 <br />[상세내역]<br /> ');
  assert.equal(area.areaText, '');
  assert.equal(area.buildingAreaSqm, null);
});

test('시각 문자열을 사람이 읽는 모양으로', () => {
  assert.equal(hmText('1000'), '10:00');
  assert.equal(hmText('0930'), '09:30');
  assert.equal(hmText('9'), '09:00');
  assert.equal(hmText(null), '');
});

test('온비드 응답의 명도책임·배분요구종기·입찰방식을 함께 저장한다', () => {
  const row = {
    onbidCltrno: 1, cltrMngNo: '2024-1100-086433', pbctCdtnNo: 5988361, onbidPbancNo: 887335, pbctNo: 10061009,
    onbidCltrNm: '부산광역시 금정구 서동 37-17 교육연구시설', prptDivNm: '기타일반재산',
    cltrUsgMclsCtgrNm: '상가용및업무용건물', cltrUsgSclsCtgrNm: '교육연구시설',
    apslEvlAmt: 411790440, lowstBidPrcIndctCont: '450000000', usbdNft: 3, cltrBidEndDt: '202705121700',
    lctnSdnm: '부산광역시', lctnSggnm: '금정구', lctnEmdNm: '서동',
    bldSqms: 333.13, landSqms: 142.8,
    evcRsbyTrgtCont: '낙찰자', dtbtRqrEdtmCont: '2027-03-01',
    bidDivNm: '전자입찰', bidMthodNm: '최고가방식', cptnMthodNm: '일반경쟁',
    orgNm: '한국자산관리공사', pbctStatNm: '입찰진행중',
  };
  const item = onbidItem(row, false);
  assert.equal(item.evcRsbyTrgtCont, undefined);
  assert.equal(item.evictionResponsibility, '낙찰자');
  assert.equal(item.demandDeadline, '2027-03-01');
  assert.equal(item.bidMethod, '전자입찰 · 최고가방식 · 일반경쟁');
  assert.equal(item.buildingAreaSqm, 333.13);
  assert.equal(item.landAreaSqm, 142.8);
  assert.match(item.areaText, /건물 333\.13㎡ · 토지 142\.8㎡/);
});

test('주소에서 시군구 코드와 법정동을 찾는다', () => {
  assert.deepEqual(lawdCodesOf('서울특별시 강남구'), ['11680']);
  assert.deepEqual(lawdCodesOf('경기도 수원시 팔달구'), ['41115']);
  assert.ok(lawdCodesOf('경기도 수원시').includes('41111'));
  assert.deepEqual(lawdCodesOf('광주광역시 남구'), ['12270']);
  assert.deepEqual(lawdCodesOf('전라남도 목포시'), ['12110']);
  assert.equal(extractDong('서울특별시 강남구 대치동 1016-3 대치동삼성3차아파트 302동 1층101호'), '대치동');
  assert.equal(extractBuildingName('서울특별시 강남구 대치동 1016-3 대치동삼성3차아파트 302동 1층101호'), '대치동삼성3차');
});

test('국토부 실거래 XML 을 읽어 전유면적 기준 평균 시세를 낸다', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <response><header><resultCode>000</resultCode><resultMsg>OK</resultMsg></header>
  <body><items>
    <item><dealAmount>120,000</dealAmount><excluUseAr>84.97</excluUseAr><umdNm>대치동</umdNm><aptNm>대치동삼성3차아파트</aptNm><floor>3</floor><dealYear>2026</dealYear><dealMonth>11</dealMonth><dealDay>12</dealDay></item>
    <item><dealAmount>130,000</dealAmount><excluUseAr>84.97</excluUseAr><umdNm>대치동</umdNm><aptNm>대치동삼성3차아파트</aptNm><floor>5</floor><dealYear>2026</dealYear><dealMonth>12</dealMonth><dealDay>2</dealDay></item>
    <item><dealAmount>50,000</dealAmount><excluUseAr>59.9</excluUseAr><umdNm>대치동</umdNm><aptNm>다른아파트</aptNm><floor>1</floor><dealYear>2026</dealYear><dealMonth>12</dealMonth><dealDay>3</dealDay></item>
  </items></body></response>`;
  const trades = parseMolitResponse(xml);
  assert.equal(trades.length, 3);
  const estimate = estimateFromTrades(trades, { areaSqm: 84.97, umdNm: '대치동', buildingName: '대치동삼성3차아파트' });
  assert.equal(estimate.count, 2);
  assert.equal(estimate.priceWon, 1_250_000_000);
  assert.match(estimate.period, /2026-11~2026-12/);
});

test('MOLIT_SERVICE_KEY 가 없으면 실거래 연동은 조용히 건너뛴다', async () => {
  const items = [{ category: 'APARTMENT', region: '서울특별시 강남구', buildingAreaSqm: 84.97 }];
  const stats = await applyMolitEstimates(items, { serviceKey: '' });
  assert.equal(stats.applied, 0);
  assert.match(stats.skipped, /MOLIT_SERVICE_KEY/);
  assert.equal(items[0].estimatedMarketWon, undefined);
});

test('키가 있으면 실거래를 받아 estimatedMarketWon 을 붙인다', async () => {
  const xml = `<response><header><resultCode>000</resultCode><resultMsg>OK</resultMsg></header><body><items>
    <item><dealAmount>120,000</dealAmount><excluUseAr>84.97</excluUseAr><umdNm>대치동</umdNm><aptNm>대치동삼성3차아파트</aptNm><dealYear>2026</dealYear><dealMonth>12</dealMonth><dealDay>2</dealDay></item>
  </items></body></response>`;
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return { status: 200, text: async () => xml };
  };
  const items = [{
    category: 'APARTMENT', region: '서울특별시 강남구', address: '서울특별시 강남구 대치동 1016-3',
    name: '서울특별시 강남구 대치동 1016-3 대치동삼성3차아파트 302동 1층101호', buildingAreaSqm: 84.97,
  }];
  const stats = await applyMolitEstimates(items, {
    serviceKey: 'TEST_KEY', fetchImpl, delayMs: 0, monthsBack: 1, today: new Date('2026-12-18T00:00:00Z'),
  });
  assert.equal(stats.applied, 1);
  assert.equal(items[0].estimatedMarketWon, 1_200_000_000);
  assert.match(items[0].estimatedMarketNote, /국토부 실거래 1건 평균/);
  assert.match(urls[0], /LAWD_CD=11680/);
  assert.match(urls[0], /DEAL_YMD=202612/);
});

// ---- v1.4.1 추가: 유찰 횟수 (dspslSeq - 1 오표시 수정) ----

test('기일내역의 유찰(002) 기일 수를 유찰 횟수로 센다', () => {
  assert.equal(isFailedAuctionResult('002'), true);
  assert.equal(isFailedAuctionResult('유찰'), true);
  assert.equal(isFailedAuctionResult(''), false);
  assert.equal(isFailedAuctionResult('001'), false);

  const schedule = [
    { dateTime: '2026-10-13 10:00', minimumBidWon: 143000000, result: '002' },
    { dateTime: '2026-11-17 10:00', minimumBidWon: 114400000, result: '002' },
    { dateTime: '2026-12-22 10:00', minimumBidWon: 91520000, result: '' },
    { dateTime: '2026-12-29 14:00', minimumBidWon: 0, result: '' },
  ];
  // 공식 유찰 횟수(flbdNcnt)가 있으면 그 값을 먼저 믿는다.
  assert.equal(parseFailCount({ flbdNcnt: '2' }, schedule), 2);
  assert.equal(parseFailCount({ flbdNcnt: 3 }, schedule), 3);
  assert.equal(parseFailCount({ flbdNcnt: '0' }, schedule), 0);
  // 없으면 기일내역의 유찰 기일 수.
  assert.equal(parseFailCount({}, schedule), 2);
  assert.equal(parseFailCount(null, [{ result: '' }, { result: '' }]), 0);
  // 상세 정보가 전혀 없으면 추정하지 않고 null.
  assert.equal(parseFailCount({}, []), null);
  assert.equal(parseFailCount(undefined, undefined), null);
});

test('기일내역이 없으면 최저가 비율로 유찰 횟수를 추정한다 (감정가 4억 7,100만 / 최저 3억 144만 → 2회)', () => {
  // 실기기 제보 물건 — 감정가 4억 7,100만, 최저가 3억 144만(64.0%), 유찰 0회로 잘못 표시되던 사례.
  assert.equal(estimateFailCount(471000000, 301440000, 'COURT'), 2);
  assert.equal(estimateFailCount(300000000, 300000000, 'COURT'), 0);
  assert.equal(estimateFailCount(300000000, 240000000, 'COURT'), 1);
  assert.equal(estimateFailCount(10000000, 4096000, 'COURT'), 4);
  assert.equal(estimateFailCount(256000000, 230400000, 'ONBID'), 1);
  // 감정가·최저가가 없거나 최저가가 감정가보다 크면 추정하지 않는다.
  assert.equal(estimateFailCount(0, 100000000, 'COURT'), null);
  assert.equal(estimateFailCount(100000000, 0, 'COURT'), null);
  assert.equal(estimateFailCount(100000000, 120000000, 'COURT'), null);
});

test('법원 물건 기본값은 물건일련번호가 아니라 비율 추정 + 출처 표시', () => {
  const replayed = courtFailCount(471000000, 301440000);
  assert.equal(replayed.failCount, 2);
  assert.equal(replayed.failCountSource, 'estimated');
  // 1번 물건(dspslSeq=1)이어도 신건이 아니면 0이 아니다 — dspslSeq - 1 을 쓰지 않는다.
  const unknown = courtFailCount(0, 100000000);
  assert.equal(unknown.failCount, 0);
  assert.equal(unknown.failCountSource, 'unknown');
});
