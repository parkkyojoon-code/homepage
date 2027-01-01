import { NextRequest, NextResponse } from 'next/server'
import { google } from 'googleapis'
import { blockedLegacyCourse } from '@/lib/regular/legacy'

// 환경변수에서 설정 로드
const GOOGLE_SHEET_ID = process.env.GOOGLE_SHEET_ID || '1jzwafX-L-QatwQUxlv5VnLqYZIZB3GQjRKmTEUp2L3g'
const SHEET_NAME = '수업 신청'  // Python apply_checker.py와 같은 시트 사용

// Google Sheets API 인증
async function getGoogleSheetsClient() {
  // 환경변수에서 서비스 계정 JSON 가져오기
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '{}')
  
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  })

  const sheets = google.sheets({ version: 'v4', auth })
  return sheets
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    if (blockedLegacyCourse(body.courseId) || blockedLegacyCourse(body.productId) ||
        (body.courseType === 'surinonseul' && process.env.REGULAR27_PUBLIC_ENABLED === 'true')) {
      return NextResponse.json({ success:false, error:'정규반은 수업 목록에서 다시 신청해 주세요.' }, { status:410 })
    }
    
    const {
      userType,        // 신청자 유형: '학생' 또는 '학부모'
      studentName,
      parentPhone,
      studentPhone,
      birthYear,
      courseType,      // 수업 종류: 'surinonseul', 'surinonseul-trial', 'sunung', 'sunung-trial'
      confirmPayment,
      agreePrivacy,
      timestamp
    } = body

    // 유효성 검사
    if (!userType || !studentName || !parentPhone || !studentPhone || !birthYear || !courseType) {
      return NextResponse.json(
        { success: false, error: '필수 항목을 모두 입력해주세요' },
        { status: 400 }
      )
    }

    // 타임스탬프 포맷
    const formattedTimestamp = new Date(timestamp).toLocaleString('ko-KR', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })

    // 수업 종류에 따라 컬럼 G~J 결정 (구글폼 형식에 맞춤)
    let surinonseulRegular = ''   // G: [수리논술] "정규 수업" 신청
    let surinonseulTrial = ''     // H: [수리논술] "체험 수업" 신청
    let sunungSelect = ''         // I: [수능 수학] 수업 선택 (블루프린트/노베탈출)
    let sunungRegular = ''        // J: [수능 수학] 정규 수업 신청

    // 수업명 매핑 - 구글폼과 동일한 형식
    switch (courseType) {
      case 'surinonseul':
        surinonseulRegular = '【수리논술 현강】 서울 대치ㅣ개강일정 추후 안내'
        break
      case 'surinonseul-trial':
        surinonseulTrial = '【수리논술 체험수업】 서울 대치ㅣ체험수업 일정 추후 안내'
        break
      case 'sunung-blueprint':
        // 수능수학 블루프린트 (1~3등급)
        sunungSelect = '【블루프린트】 수업ㅣ1~3등급 대상 학생'
        sunungRegular = '【수능수학 온라인】ㅣ개강일정 추후 안내'
        break
      case 'sunung-escape':
        // 수능수학 노베탈출 (3등급 이하)
        sunungSelect = '【노베탈출】 수업ㅣ3등급 이하 학생'
        sunungRegular = '【수능수학 온라인】ㅣ개강일정 추후 안내'
        break
    }

    let sheetSuccess = false
    let sheetErrorMessage = ''

    // 환경변수 확인
    const serviceAccountJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON
    console.log('=== 구글 시트 연동 디버깅 ===')
    console.log('GOOGLE_SHEET_ID:', GOOGLE_SHEET_ID)
    console.log('GOOGLE_SERVICE_ACCOUNT_JSON 존재:', !!serviceAccountJson)
    console.log('JSON 길이:', serviceAccountJson?.length || 0)

    // 구글 시트에 데이터 추가 (알림톡은 Python apply_checker.py가 발송)
    try {
      if (!serviceAccountJson || serviceAccountJson === '{}') {
        throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON 환경변수가 설정되지 않았습니다')
      }

      const sheets = await getGoogleSheetsClient()
      
      // 새 행 데이터 (A~P 컬럼) - 구글폼 형식에 맞춤
      // N 컬럼 (문자 발송)은 비워둠 - Python apply_checker.py가 발송 후 기록
      const rowData = [
        formattedTimestamp,                                        // A: 타임스탬프
        userType === '학생' ? '학생 본인' : userType,              // B: 신청자는 어떤 분이신가요?
        studentName,                                               // C: 학생 이름
        parentPhone,                                               // D: 학부모님 연락처
        studentPhone,                                              // E: 학생 연락처
        birthYear,                                                 // F: 학생 출생년도
        surinonseulRegular,                                        // G: [수리논술] "정규 수업" 신청
        surinonseulTrial,                                          // H: [수리논술] "체험 수업" 신청
        sunungSelect,                                              // I: [수능 수학] 수업 선택
        sunungRegular,                                             // J: [수능 수학] 정규 수업 신청
        confirmPayment ? '넵, 확인하였습니다.' : '',               // K: 원비 납부 확인
        agreePrivacy ? '넵, 동의합니다.' : '',                     // L: 개인정보 수집 동의
        '',                                                        // M: 결제 상태
        '',                                                        // N: 문자 발송 (Python이 기록)
        '',                                                        // O: 청구서 발송
        ''                                                         // P: 청구서 ID
      ]

      console.log('구글 시트 API 호출 시도...')
      
      await sheets.spreadsheets.values.append({
        spreadsheetId: GOOGLE_SHEET_ID,
        range: `${SHEET_NAME}!A:P`,
        valueInputOption: 'USER_ENTERED',
        requestBody: {
          values: [rowData]
        }
      })
      
      console.log('구글 시트 저장 성공!')
      sheetSuccess = true
    } catch (sheetError: any) {
      sheetErrorMessage = sheetError?.message || String(sheetError)
      console.error('=== 구글 시트 저장 오류 ===')
      console.error('에러 메시지:', sheetErrorMessage)
      console.error('전체 에러:', sheetError)
    }

    // 개발 환경에서도 에러 메시지 표시
    if (!sheetSuccess) {
      console.log('구글 시트 연동 실패:', sheetErrorMessage)
      if (process.env.NODE_ENV === 'development') {
        console.log('개발 모드: 성공 처리로 변경')
        sheetSuccess = true
      }
    }

    if (sheetSuccess) {
      return NextResponse.json({ 
        success: true, 
        message: '수강 신청이 완료되었습니다. 곧 안내 문자가 발송됩니다.'
      })
    } else {
      return NextResponse.json(
        { success: false, error: '신청 저장 중 오류가 발생했습니다' },
        { status: 500 }
      )
    }

  } catch (error) {
    console.error('수강 신청 처리 오류:', error)
    
    return NextResponse.json(
      { success: false, error: '신청 처리 중 오류가 발생했습니다' },
      { status: 500 }
    )
  }
}
