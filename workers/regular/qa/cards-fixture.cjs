'use strict'

// Supply raw, in-memory Sheets cells. The application still has to locate each
// column, match the response against the DB and check the shipping fields.
function cardFixture() {
  const config = {
    spreadsheetId: 'synthetic_regular27_card_responses', sheetId: 0, title: '검수용 학생카드',
    startsAt: '2027-01-01T00:00:00+09:00',
    headers: {
      timestamp: '응답 시각', name: '본인 이름', studentPhone: { title: '학생 연락처', column: 3 },
      guardianPhone: '보호자 연락처', class: '수업 지역',
      address: {
        name: '수령인', postalCode: '우편번호', street: '도로명 주소', detail: '상세 주소',
        studentPhone: { title: '학생 연락처', column: 10 },
      },
    },
    classAnswers: { online: ['온라인'], sat: ['대치'] },
  }
  const titles = ['응답 시각', '본인 이름', '학생 연락처', '보호자 연락처', '수업 지역',
    '수령인', '우편번호', '도로명 주소', '상세 주소', '학생 연락처']
  const rows = [titles]
  let unavailable = false
  function submit({name, studentPhone, guardianPhone}, answer, shipping) {
    rows.push(['2027-02-26T12:00:00+09:00', name, studentPhone, guardianPhone || studentPhone, answer,
      ...(shipping ? [name, '01234', '가상 검수로 1', '검수동 101호', studentPhone] : [])])
  }
  const cell = value => value === undefined ? {} : {userEnteredValue: {stringValue: value}}
  function block(range) {
    const prefix = "'" + config.title + "'!"
    if (range === prefix + '1:1') return {rowData: [{values: titles.map(cell)}]}
    const column = titles.findIndex((_, index) => {
      const letter = String.fromCharCode(65 + index)
      return range === prefix + letter + ':' + letter
    })
    if (column < 0) throw Error('UNEXPECTED_CARD_RANGE')
    return {startColumn: column, rowData: rows.map(row => ({values: [cell(row[column])]}))}
  }
  const api = {
    async call(method, path, body) {
      const root = '/spreadsheets/' + config.spreadsheetId + '?'
      if (method !== 'GET' || body !== undefined || !path.startsWith(root)) throw Error('UNEXPECTED_CARD_REQUEST')
      if (unavailable) throw Error('SYNTHETIC_CARD_OUTAGE')
      const ranges = new URLSearchParams(path.slice(root.length)).getAll('ranges')
      return {
        spreadsheetId: config.spreadsheetId, properties: {timeZone: 'Asia/Seoul'},
        sheets: [{properties: {
          sheetId: config.sheetId, title: config.title, sheetType: 'GRID',
          gridProperties: {rowCount: 1000, columnCount: titles.length},
        }, data: ranges.map(block)}],
      }
    },
  }
  return {api, config, submit, setUnavailable(value) {unavailable = value}}
}
module.exports = {cardFixture}
