"use client"

import { useState, useEffect } from "react"
import { useParams, useRouter, useSearchParams } from "next/navigation"
import { motion } from "framer-motion"
import { CheckCircle, ArrowLeft, Loader2 } from "lucide-react"
import Link from "next/link"
import { calcSubjectSelectionPrice, type SubjectSelection } from "@/lib/subjectPricing"
import type { PurchaseProcess } from '@/lib/purchase-process'
import ProcessTwoApplicationForm from '@/components/daechion/ApplicationForm'
import CartCheckout from '@/components/daechion/CartCheckout'
import {isMathEssayCategory} from '@/lib/class-categories'
import { isRegularProductId } from '@/lib/regular/public'
import OperonStudent from '@/components/regular/OperonStudent'

// 수업 정보
const courseTypeMap = (category: string, option: string, campus: string, hasSubjectSelection: boolean): string => {
  const isOnline = option !== 'offline'
  if (hasSubjectSelection) {
    return isOnline ? 'sunung-subject-select-online' : 'sunung-subject-select-offline'
  }
  if (isMathEssayCategory(category)) {
    return isOnline ? 'surinonseul-online' : `surinonseul-offline`
  }
  return isOnline ? 'sunung-blueprint-online' : 'sunung-blueprint-offline'
}

export default function ApplyPage() {
  const { id } = useParams<{ id: string }>()
  if (isRegularProductId(id)) return <OperonStudent stage="apply" productId={id} />
  return <CatalogApplication key={id} courseId={id} />
}

function CatalogApplication({ courseId }: { courseId: string }) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const option = searchParams.get('option') || 'online'
  const campus = searchParams.get('campus') || '인천 송도'

  const [classData, setClassData] = useState<{
    id:string; name: string; category: string
    purchaseProcess?: PurchaseProcess
    orderCheckout?:boolean
    onlinePrice: number; offlinePrice: number
    textbookIncluded: boolean; textbookPrice: number
    subjectSelection: SubjectSelection | null
  } | null>(null)
  const [classLoading, setClassLoading] = useState(true)
  // 과목 개수 선택형 신청(예: 수능수학 추월반)에서 학생이 선택한 과목들
  const [selectedSubjects, setSelectedSubjects] = useState<string[]>([])

  useEffect(() => {
    fetch(`/api/classes/${courseId}`,{cache:'no-store'})
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (data) setClassData({
          id:data.id,
          name: data.name,
          purchaseProcess: data.purchaseProcess,
          orderCheckout:data.orderCheckout===true,
          category: data.category,
          onlinePrice: data.modes?.online?.price ?? 0,
          offlinePrice: data.modes?.offline?.price ?? 0,
          textbookIncluded: data.textbook?.included ?? false,
          textbookPrice: data.textbook?.price ?? 0,
          subjectSelection: data.subjectSelection ?? null,
        })
        setClassLoading(false)
      })
      .catch(() => setClassLoading(false))
  }, [courseId])

  const hasSubjectSelection = !!classData?.subjectSelection
  const courseType = classData ? courseTypeMap(classData.category, option, campus, hasSubjectSelection) : ''
  const course = {
    title: classData?.name ?? '수업',
    category: classData?.category ?? '',
    courseType: option === 'offline' ? courseType : courseType,
    campus,
  }

  const modePrice = classData
    ? (hasSubjectSelection
        ? calcSubjectSelectionPrice(classData.subjectSelection, selectedSubjects.length)
        : (option === 'offline' ? classData.offlinePrice : classData.onlinePrice))
    : 0
  const textbookAmount = classData?.textbookIncluded ? classData.textbookPrice : 0
  const totalAmount = modePrice + textbookAmount

  const toggleSubject = (subject: string) => {
    setSelectedSubjects(prev =>
      prev.includes(subject) ? prev.filter(s => s !== subject) : [...prev, subject]
    )
  }

  const [isMobile, setIsMobile] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isComplete, setIsComplete] = useState(false)

  // Form state
  const [formData, setFormData] = useState({
    userType: "",       // 학생 or 학부모
    studentName: "",
    parentPhone: "",
    studentPhone: "",
    birthYear: "",
    confirmPayment: false,
    agreePrivacy: false
  })

  const [errors, setErrors] = useState<{ [key: string]: string }>({})

  useEffect(() => {
    const checkMobile = () => setIsMobile(window.innerWidth < 768)
    checkMobile()
    window.addEventListener('resize', checkMobile)
    return () => window.removeEventListener('resize', checkMobile)
  }, [])

  // 로딩 중
  if (classLoading) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#000' }}>
        <div style={{ width: 36, height: 36, border: '3px solid rgba(255,255,255,0.1)', borderTop: '3px solid #0066FF', borderRadius: '50%', animation: 'spin 0.7s linear infinite' }} />
      </div>
    )
  }

  // 클래스 없음
  if (!classData) {
    return (
      <div style={{ minHeight: '100vh', background: '#000', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', flexDirection: 'column', gap: 16 }}>
        <h1 style={{ fontSize: '1.5rem' }}>클래스를 찾을 수 없습니다</h1>
        <button onClick={() => router.push('/classes')} style={{ padding: '12px 24px', background: 'linear-gradient(135deg, #0066FF, #4d8bf5)', border: 'none', borderRadius: 8, color: '#fff', cursor: 'pointer' }}>
          클래스 목록으로 돌아가기
        </button>
      </div>
    )
  }

  if (classData.purchaseProcess === 'PROCESS_2') {
    if(classData.orderCheckout&&option!=='offline')return <CartCheckout key={classData.id} initialProductId={classData.id}/>
    return <ProcessTwoApplicationForm key={`${classData.id}:${option}:${campus}`} productId={classData.id} name={classData.name}
      mode={option==='offline'?'OFFLINE':'ONLINE'} campus={option==='offline'?campus:''}
      tuition={option==='offline'?classData.offlinePrice:classData.onlinePrice} textbook={classData.textbookIncluded?classData.textbookPrice:0}/>
  }

  const validateForm = () => {
    const newErrors: { [key: string]: string } = {}

    if (hasSubjectSelection && selectedSubjects.length === 0) {
      newErrors.selectedSubjects = "신청할 과목을 1개 이상 선택해주세요"
    }
    if (!formData.userType) {
      newErrors.userType = "신청자 유형을 선택해주세요"
    }
    if (!formData.studentName.trim()) {
      newErrors.studentName = "학생 이름을 입력해주세요"
    }
    if (!formData.parentPhone.trim()) {
      newErrors.parentPhone = "학부모님 연락처를 입력해주세요"
    } else if (!/^01[0-9]-?[0-9]{3,4}-?[0-9]{4}$/.test(formData.parentPhone.replace(/-/g, ''))) {
      newErrors.parentPhone = "올바른 연락처 형식이 아닙니다"
    }
    if (!formData.studentPhone.trim()) {
      newErrors.studentPhone = "학생 연락처를 입력해주세요"
    }
    if (!formData.birthYear.trim()) {
      newErrors.birthYear = "출생년도를 입력해주세요"
    } else if (!/^(19|20)\d{2}$/.test(formData.birthYear)) {
      newErrors.birthYear = "올바른 출생년도를 입력해주세요 (예: 2007)"
    }
    if (!formData.confirmPayment) {
      newErrors.confirmPayment = "원비 안내 확인에 동의해주세요"
    }
    if (!formData.agreePrivacy) {
      newErrors.agreePrivacy = "개인정보 수집에 동의해주세요"
    }

    setErrors(newErrors)
    return Object.keys(newErrors).length === 0
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    
    if (!validateForm()) return

    setIsSubmitting(true)

    try {
      // 구글 시트로 데이터 전송
      const response = await fetch('/api/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...formData,
          courseId,
          courseType: course.courseType,
          campus: course.campus,
          modePrice,
          textbookAmount,
          totalAmount,
          selectedSubjects: hasSubjectSelection ? selectedSubjects : undefined,
          timestamp: new Date().toISOString()
        })
      })

      const result = await response.json()
      if (response.ok && result?.success === true) {
        setIsComplete(true)
      } else {
        setErrors({ submit: result?.code === 'CLASS_UNAVAILABLE'
          ? '현재 신청할 수 없는 수업입니다. 수업 목록에서 다시 확인해 주세요.'
          : '신청이 완료되지 않았습니다. 담당자에게 문의해 주세요.' })
      }
    } catch {
      setErrors({ submit: '신청 결과를 확인할 수 없습니다. 다시 신청하기 전에 담당자에게 확인해 주세요.' })
    } finally {
      setIsSubmitting(false)
    }
  }

  // 완료 화면
  if (isComplete) {
    return (
      <div style={{
        minHeight: '100vh',
        background: '#000000',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '2rem'
      }}>
        <motion.div
          initial={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.5 }}
          style={{
            background: 'linear-gradient(135deg, rgba(0, 102, 255, 0.1) 0%, rgba(0, 221, 255, 0.05) 100%)',
            border: '1px solid rgba(0, 102, 255, 0.2)',
            borderRadius: '24px',
            padding: isMobile ? '3rem 2rem' : '4rem',
            textAlign: 'center',
            maxWidth: '500px',
            width: '100%'
          }}
        >
          <motion.div
            initial={{ scale: 0 }}
            animate={{ scale: 1 }}
            transition={{ delay: 0.2, type: 'spring', stiffness: 200 }}
            style={{
              width: '80px',
              height: '80px',
              background: 'linear-gradient(135deg, #0066FF, #00DDFF)',
              borderRadius: '50%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              margin: '0 auto 2rem',
              boxShadow: '0 0 40px rgba(0, 102, 255, 0.5)'
            }}
          >
            <CheckCircle size={40} color="white" />
          </motion.div>

          <h1 style={{
            fontSize: isMobile ? '1.75rem' : '2rem',
            fontWeight: '800',
            color: '#FFFFFF',
            marginBottom: '1rem'
          }}>
            수강신청 감사합니다
          </h1>

          <p style={{
            fontSize: '1.1rem',
            color: '#B0B0B0',
            lineHeight: 1.7,
            marginBottom: '2rem'
          }}>
            입력해주신 학부모님 번호로<br />
            원비 안내드리도록 하겠습니다.
          </p>

          <Link
            href="/"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.5rem',
              padding: '1rem 2rem',
              background: 'rgba(255, 255, 255, 0.1)',
              border: '1px solid rgba(255, 255, 255, 0.2)',
              borderRadius: '100px',
              color: '#FFFFFF',
              fontSize: '1rem',
              fontWeight: '600',
              textDecoration: 'none',
              transition: 'all 0.3s'
            }}
          >
            <ArrowLeft size={18} />
            홈으로 돌아가기
          </Link>
        </motion.div>
      </div>
    )
  }

  return (
    <div style={{
      minHeight: '100vh',
      background: '#000000',
      paddingTop: '140px',
      paddingBottom: '4rem'
    }}>
      <div style={{
        maxWidth: '600px',
        margin: '0 auto',
        padding: '0 1.5rem'
      }}>
        {/* 뒤로가기 */}
        <Link
          href={`/classes/${courseId}`}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '0.5rem',
            color: 'rgba(255, 255, 255, 0.6)',
            textDecoration: 'none',
            fontSize: '0.9rem',
            marginBottom: '2rem',
            transition: 'color 0.2s'
          }}
        >
          <ArrowLeft size={18} />
          수업 정보로 돌아가기
        </Link>

        {/* 헤더 */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
          style={{ marginBottom: '2rem' }}
        >
          <div style={{
            display: 'inline-block',
            padding: '0.375rem 1rem',
            background: 'rgba(0, 102, 255, 0.15)',
            borderRadius: '100px',
            marginBottom: '1rem'
          }}>
            <span style={{
              fontSize: '0.875rem',
              fontWeight: '600',
              color: '#0099FF'
            }}>
              {course.category}
            </span>
          </div>

          <h1 style={{
            fontSize: isMobile ? '1.75rem' : '2.25rem',
            fontWeight: '800',
            color: '#FFFFFF',
            marginBottom: '0.5rem'
          }}>
            {course.title}
          </h1>
          <p style={{
            fontSize: '1rem',
            color: '#808080'
          }}>
            수강 신청서
          </p>
        </motion.div>

        {/* 과목 개수 선택 (예: 수능수학 추월반 — 수1/수2/미적 원하는 만큼 선택) */}
        {classData?.subjectSelection && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.03 }}
            style={{
              background: 'rgba(255, 255, 255, 0.03)',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              borderRadius: '16px',
              padding: '1.25rem 1.5rem',
              marginBottom: '1.5rem'
            }}
          >
            <p style={{ fontSize: '0.9rem', fontWeight: 600, color: '#FFFFFF', marginBottom: '0.75rem' }}>
              신청할 과목을 선택해주세요 <span style={{ color: '#FF4444' }}>*</span>
              <span style={{ fontWeight: 400, color: '#808080', fontSize: '0.8rem' }}> (원하는 만큼 선택 가능)</span>
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem' }}>
              {classData.subjectSelection.subjects.map(subject => {
                const selected = selectedSubjects.includes(subject)
                return (
                  <button
                    type="button"
                    key={subject}
                    onClick={() => toggleSubject(subject)}
                    style={{
                      padding: '0.6rem 1.1rem',
                      borderRadius: '10px',
                      cursor: 'pointer',
                      fontSize: '0.95rem',
                      fontWeight: 600,
                      background: selected ? 'rgba(0, 102, 255, 0.2)' : 'rgba(255, 255, 255, 0.05)',
                      border: selected ? '1px solid rgba(0, 102, 255, 0.5)' : '1px solid rgba(255, 255, 255, 0.1)',
                      color: selected ? '#FFFFFF' : '#B0B0B0',
                      transition: 'all 0.2s'
                    }}
                  >
                    {selected ? '✓ ' : ''}{subject}
                  </button>
                )
              })}
            </div>
            {errors.selectedSubjects && (
              <p style={{ color: '#FF4444', fontSize: '0.8rem', marginTop: '0.75rem' }}>{errors.selectedSubjects}</p>
            )}
          </motion.div>
        )}

        {/* 결제 예정 금액 */}
        {classData && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.05 }}
            style={{
              background: 'rgba(0, 102, 255, 0.08)',
              border: '1px solid rgba(0, 102, 255, 0.25)',
              borderRadius: '16px',
              padding: '1.25rem 1.5rem',
              marginBottom: '1.5rem'
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: textbookAmount > 0 ? '4px' : 0 }}>
              <span style={{ fontSize: '0.9rem', color: '#B0B0B0' }}>
                {hasSubjectSelection
                  ? (selectedSubjects.length > 0 ? `선택 과목 (${selectedSubjects.join(', ')})` : '선택 과목 (미선택)')
                  : `${option === 'offline' ? '오프라인 수업' : '온라인 수업'}${course.campus && option === 'offline' ? ` (${course.campus})` : ''}`
                }
              </span>
              <span style={{ fontSize: '0.9rem', color: '#B0B0B0' }}>{modePrice.toLocaleString()}원</span>
            </div>
            {textbookAmount > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px' }}>
                <span style={{ fontSize: '0.9rem', color: '#B0B0B0' }}>교재비 (필수 포함)</span>
                <span style={{ fontSize: '0.9rem', color: '#B0B0B0' }}>{textbookAmount.toLocaleString()}원</span>
              </div>
            )}
            <div style={{ height: '1px', background: 'rgba(255,255,255,0.1)', margin: '10px 0' }} />
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '1rem', fontWeight: '700', color: '#FFFFFF' }}>총 결제 예정 금액</span>
              <span style={{ fontSize: '1.3rem', fontWeight: '800', color: '#0099FF' }}>{totalAmount.toLocaleString()}원</span>
            </div>
          </motion.div>
        )}

        {/* 폼 */}
        <motion.form
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5, delay: 0.1 }}
          onSubmit={handleSubmit}
          style={{
            background: 'rgba(255, 255, 255, 0.02)',
            border: '1px solid rgba(255, 255, 255, 0.1)',
            borderRadius: '20px',
            padding: isMobile ? '1.5rem' : '2rem'
          }}
        >
          {/* 신청자 유형 */}
          <div style={{ marginBottom: '1.5rem' }}>
            <label style={{
              display: 'block',
              fontSize: '0.9rem',
              fontWeight: '600',
              color: '#FFFFFF',
              marginBottom: '0.75rem'
            }}>
              신청자는 어떤 분이신가요? <span style={{ color: '#FF4444' }}>*</span>
            </label>
            <div style={{ display: 'flex', gap: '1rem' }}>
              <label style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
                cursor: 'pointer',
                padding: '0.75rem 1.25rem',
                background: formData.userType === '학생' ? 'rgba(0, 102, 255, 0.2)' : 'rgba(255, 255, 255, 0.05)',
                border: formData.userType === '학생' ? '1px solid rgba(0, 102, 255, 0.5)' : '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: '10px',
                transition: 'all 0.2s'
              }}>
                <input
                  type="radio"
                  name="userType"
                  value="학생"
                  checked={formData.userType === '학생'}
                  onChange={(e) => setFormData({ ...formData, userType: e.target.value })}
                  style={{ accentColor: '#0066FF' }}
                />
                <span style={{ color: '#FFFFFF', fontSize: '0.95rem' }}>학생 본인</span>
              </label>
              <label style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
                cursor: 'pointer',
                padding: '0.75rem 1.25rem',
                background: formData.userType === '학부모' ? 'rgba(0, 102, 255, 0.2)' : 'rgba(255, 255, 255, 0.05)',
                border: formData.userType === '학부모' ? '1px solid rgba(0, 102, 255, 0.5)' : '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: '10px',
                transition: 'all 0.2s'
              }}>
                <input
                  type="radio"
                  name="userType"
                  value="학부모"
                  checked={formData.userType === '학부모'}
                  onChange={(e) => setFormData({ ...formData, userType: e.target.value })}
                  style={{ accentColor: '#0066FF' }}
                />
                <span style={{ color: '#FFFFFF', fontSize: '0.95rem' }}>학부모</span>
              </label>
            </div>
            {errors.userType && (
              <p style={{ color: '#FF4444', fontSize: '0.8rem', marginTop: '0.5rem' }}>{errors.userType}</p>
            )}
          </div>

          {/* 학생 이름 */}
          <div style={{ marginBottom: '1.5rem' }}>
            <label style={{
              display: 'block',
              fontSize: '0.9rem',
              fontWeight: '600',
              color: '#FFFFFF',
              marginBottom: '0.5rem'
            }}>
              학생 이름 <span style={{ color: '#FF4444' }}>*</span>
            </label>
            <input
              type="text"
              value={formData.studentName}
              onChange={(e) => setFormData({ ...formData, studentName: e.target.value })}
              placeholder="학생 이름을 입력해주세요"
              style={{
                width: '100%',
                padding: '1rem',
                background: 'rgba(255, 255, 255, 0.05)',
                border: errors.studentName ? '1px solid #FF4444' : '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: '12px',
                color: '#FFFFFF',
                fontSize: '1rem',
                outline: 'none',
                transition: 'all 0.2s'
              }}
            />
            {errors.studentName && (
              <p style={{ color: '#FF4444', fontSize: '0.8rem', marginTop: '0.5rem' }}>{errors.studentName}</p>
            )}
          </div>

          {/* 학부모 연락처 */}
          <div style={{ marginBottom: '1.5rem' }}>
            <label style={{
              display: 'block',
              fontSize: '0.9rem',
              fontWeight: '600',
              color: '#FFFFFF',
              marginBottom: '0.5rem'
            }}>
              학부모님 연락처 <span style={{ color: '#FF4444' }}>*</span>
            </label>
            <input
              type="tel"
              value={formData.parentPhone}
              onChange={(e) => setFormData({ ...formData, parentPhone: e.target.value })}
              placeholder="010-0000-0000"
              style={{
                width: '100%',
                padding: '1rem',
                background: 'rgba(255, 255, 255, 0.05)',
                border: errors.parentPhone ? '1px solid #FF4444' : '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: '12px',
                color: '#FFFFFF',
                fontSize: '1rem',
                outline: 'none'
              }}
            />
            {errors.parentPhone && (
              <p style={{ color: '#FF4444', fontSize: '0.8rem', marginTop: '0.5rem' }}>{errors.parentPhone}</p>
            )}
          </div>

          {/* 학생 연락처 */}
          <div style={{ marginBottom: '1.5rem' }}>
            <label style={{
              display: 'block',
              fontSize: '0.9rem',
              fontWeight: '600',
              color: '#FFFFFF',
              marginBottom: '0.5rem'
            }}>
              학생 연락처 <span style={{ color: '#FF4444' }}>*</span>
            </label>
            <input
              type="tel"
              value={formData.studentPhone}
              onChange={(e) => setFormData({ ...formData, studentPhone: e.target.value })}
              placeholder="010-0000-0000"
              style={{
                width: '100%',
                padding: '1rem',
                background: 'rgba(255, 255, 255, 0.05)',
                border: errors.studentPhone ? '1px solid #FF4444' : '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: '12px',
                color: '#FFFFFF',
                fontSize: '1rem',
                outline: 'none'
              }}
            />
            {errors.studentPhone && (
              <p style={{ color: '#FF4444', fontSize: '0.8rem', marginTop: '0.5rem' }}>{errors.studentPhone}</p>
            )}
          </div>

          {/* 출생년도 */}
          <div style={{ marginBottom: '2rem' }}>
            <label style={{
              display: 'block',
              fontSize: '0.9rem',
              fontWeight: '600',
              color: '#FFFFFF',
              marginBottom: '0.5rem'
            }}>
              학생 출생년도 <span style={{ color: '#FF4444' }}>*</span>
            </label>
            <input
              type="text"
              value={formData.birthYear}
              onChange={(e) => setFormData({ ...formData, birthYear: e.target.value })}
              placeholder="2007"
              maxLength={4}
              style={{
                width: '100%',
                padding: '1rem',
                background: 'rgba(255, 255, 255, 0.05)',
                border: errors.birthYear ? '1px solid #FF4444' : '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: '12px',
                color: '#FFFFFF',
                fontSize: '1rem',
                outline: 'none'
              }}
            />
            {errors.birthYear && (
              <p style={{ color: '#FF4444', fontSize: '0.8rem', marginTop: '0.5rem' }}>{errors.birthYear}</p>
            )}
          </div>

          {/* 구분선 */}
          <div style={{
            height: '1px',
            background: 'rgba(255, 255, 255, 0.1)',
            margin: '2rem 0'
          }} />

          {/* 체크박스 1: 원비 확인 */}
          <div style={{ marginBottom: '1.5rem' }}>
            <label style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: '0.75rem',
              cursor: 'pointer'
            }}>
              <input
                type="checkbox"
                checked={formData.confirmPayment}
                onChange={(e) => setFormData({ ...formData, confirmPayment: e.target.checked })}
                style={{
                  width: '20px',
                  height: '20px',
                  marginTop: '2px',
                  accentColor: '#0066FF'
                }}
              />
              <span style={{
                fontSize: '0.95rem',
                color: '#B0B0B0',
                lineHeight: 1.6
              }}>
                수업은 원비 납부 완료 기준으로 최종 확정됩니다.
                <span style={{ color: '#FF4444' }}>(*납부 순으로 선착순 마감)</span>
                <br />위 내용 확인하셨나요? <span style={{ color: '#FF4444' }}>*</span>
              </span>
            </label>
            {errors.confirmPayment && (
              <p style={{ color: '#FF4444', fontSize: '0.8rem', marginTop: '0.5rem', marginLeft: '2rem' }}>{errors.confirmPayment}</p>
            )}
          </div>

          {/* 체크박스 2: 개인정보 동의 */}
          <div style={{ marginBottom: '2rem' }}>
            <label style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: '0.75rem',
              cursor: 'pointer'
            }}>
              <input
                type="checkbox"
                checked={formData.agreePrivacy}
                onChange={(e) => setFormData({ ...formData, agreePrivacy: e.target.checked })}
                style={{
                  width: '20px',
                  height: '20px',
                  marginTop: '2px',
                  accentColor: '#0066FF'
                }}
              />
              <span style={{
                fontSize: '0.95rem',
                color: '#B0B0B0',
                lineHeight: 1.6
              }}>
                개인정보 수집 동의 <span style={{ color: '#FF4444' }}>*</span>
              </span>
            </label>

            {/* 개인정보 수집 내용 */}
            <div style={{
              marginTop: '0.75rem',
              marginLeft: '2rem',
              padding: '1rem',
              background: 'rgba(255, 255, 255, 0.03)',
              borderRadius: '8px',
              fontSize: '0.85rem',
              color: '#808080',
              lineHeight: 1.7
            }}>
              <strong style={{ color: '#B0B0B0' }}>[개인정보 제공 내역]</strong><br />
              • 제공받는 자: 박교준입시연구소<br />
              • 제공 목적: 수업 / 교재 / 자료 제공 및 학습 상담 안내<br />
              • 제공 항목: 이름, 연령, 번호<br />
              • 보유 및 이용 기간: 동의일로부터 3년간 보관 후 즉시 파기<br /><br />
              <span style={{ fontSize: '0.8rem' }}>
                ※ 수업 신청 시, 수업 안내를 위해 위 내용에 필수적으로 동의하셔야 합니다.
                (동의하지 않을 경우 자료 제공 및 안내가 제한될 수 있습니다.)
              </span>
            </div>
            {errors.agreePrivacy && (
              <p style={{ color: '#FF4444', fontSize: '0.8rem', marginTop: '0.5rem', marginLeft: '2rem' }}>{errors.agreePrivacy}</p>
            )}
          </div>

          {errors.submit && (
            <p role="alert" style={{ color: '#FF9999', marginBottom: '1rem' }}>
              {errors.submit}{' '}<Link href="/classes" style={{ textDecoration: 'underline' }}>수업 목록으로 돌아가기</Link>
            </p>
          )}
          {/* 제출 버튼 */}
          <motion.button
            type="submit"
            disabled={isSubmitting}
            whileHover={{ scale: isSubmitting ? 1 : 1.02 }}
            whileTap={{ scale: isSubmitting ? 1 : 0.98 }}
            style={{
              width: '100%',
              padding: '1.25rem',
              background: isSubmitting
                ? 'rgba(0, 102, 255, 0.5)'
                : 'linear-gradient(135deg, #0066FF, #0044CC)',
              border: 'none',
              borderRadius: '14px',
              color: '#FFFFFF',
              fontSize: '1.1rem',
              fontWeight: '700',
              cursor: isSubmitting ? 'not-allowed' : 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '0.5rem',
              boxShadow: '0 8px 32px rgba(0, 102, 255, 0.3)',
              transition: 'all 0.3s'
            }}
          >
            {isSubmitting ? (
              <>
                <Loader2 size={22} style={{ animation: 'spin 1s linear infinite' }} />
                신청 중...
              </>
            ) : (
              '수강 신청하기'
            )}
          </motion.button>
        </motion.form>
      </div>

      <style jsx global>{`
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
    </div>
  )
}
