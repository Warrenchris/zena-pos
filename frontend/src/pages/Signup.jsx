import { useState } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { useDispatch } from 'react-redux'
import { setCredentials } from '../store/slices/authSlice'
import { authAPI } from '../services/api'
import Input from '../components/ui/Input'
import Checkbox from '../components/ui/Checkbox'
import Button from '../components/ui/Button'
import Card from '../components/ui/Card'
import LegalModal from '../components/LegalModal'

export default function Signup() {
  const navigate = useNavigate()
  const dispatch = useDispatch()
  const [form, setForm] = useState({
    name: '',
    email: '',
    password: '',
    shopName: '',
    shopAddress: '',
    shopPhone: ''
  })
  const [agreeTerms, setAgreeTerms] = useState(false)
  const [agreePrivacy, setAgreePrivacy] = useState(false)
  const [activeLegalModal, setActiveLegalModal] = useState(null)
  const [fieldErrors, setFieldErrors] = useState({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  const onChange = (e) => setForm({ ...form, [e.target.name]: e.target.value })

  const onAgreeTermsChange = (e) => {
    setAgreeTerms(e.target.checked)
    if (fieldErrors.agreeTerms) {
      setFieldErrors((prev) => ({ ...prev, agreeTerms: null }))
    }
  }

  const onAgreePrivacyChange = (e) => {
    setAgreePrivacy(e.target.checked)
    if (fieldErrors.agreePrivacy) {
      setFieldErrors((prev) => ({ ...prev, agreePrivacy: null }))
    }
  }

  const onSubmit = async (e) => {
    e.preventDefault()

    const clientErrors = {}
    if (!agreeTerms) {
      clientErrors.agreeTerms = 'You must accept the Terms of Service to register'
    }
    if (!agreePrivacy) {
      clientErrors.agreePrivacy = 'You must acknowledge the Privacy Policy to register'
    }

    if (Object.keys(clientErrors).length > 0) {
      setFieldErrors(clientErrors)
      return
    }

    setLoading(true)
    setError(null)
    setFieldErrors({})

    try {
      const res = await authAPI.register({
        name: form.name,
        email: form.email,
        password: form.password,
        role: 'admin',
        agreeTerms: Boolean(agreeTerms),
        agreePrivacy: Boolean(agreePrivacy),
        shop: {
          name: form.shopName,
          address: form.shopAddress,
          phone: form.shopPhone,
        },
      })
      dispatch(setCredentials(res.data))
      navigate('/dashboard')
    } catch (err) {
      const data = err?.response?.data;
      let errorMsg = 'Failed to sign up';
      if (Array.isArray(data?.errors) && data.errors.length > 0) {
        const serverFieldErrors = {}
        const generalErrors = []
        data.errors.forEach((e) => {
          const field = e.path || e.param
          if (field === 'agreeTerms' || field === 'agreePrivacy') {
            serverFieldErrors[field] = e.msg
          } else if (e.msg) {
            generalErrors.push(e.msg)
          }
        })
        if (Object.keys(serverFieldErrors).length > 0) {
          setFieldErrors((prev) => ({ ...prev, ...serverFieldErrors }))
        }
        if (generalErrors.length > 0) {
          errorMsg = generalErrors.join(', ')
          setError(errorMsg);
        }
      } else if (data?.error) {
        errorMsg = data.error;
        setError(errorMsg);
      } else {
        setError(errorMsg);
      }
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-surface-0 py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-2xl w-full">
        <Card variant="elevated" className="p-8">
          <div className="text-center mb-8">
            <div className="w-12 h-12 rounded-xl flex items-center justify-center mx-auto mb-4 shadow-sm">
              <img src="/logo.svg" alt="Zabi One" className="w-12 h-12 rounded-xl" />
            </div>
            <h2 className="text-h2 font-bold text-text-primary">Create your account</h2>
            <p className="text-body text-text-secondary mt-1">Set up your account and register your business workspace</p>
          </div>

          <form className="space-y-6" onSubmit={onSubmit}>
            {/* User Details */}
            <div className="space-y-4">
              <h3 className="text-h4 font-semibold text-text-primary border-b border-border-default pb-2">
                Administrator Details
              </h3>
              
              <Input
                id="name"
                name="name"
                label="Full Name"
                required
                placeholder="John Doe"
                value={form.name}
                onChange={onChange}
              />

              <Input
                id="email"
                name="email"
                type="email"
                label="Email Address"
                required
                placeholder="you@example.com"
                value={form.email}
                onChange={onChange}
              />

              <Input
                id="password"
                name="password"
                type="password"
                label="Password"
                required
                minLength={8}
                helperText="Must be at least 8 characters long"
                placeholder="Choose a strong password"
                value={form.password}
                onChange={onChange}
              />
            </div>

            {/* Shop Details */}
            <div className="space-y-4 pt-2">
              <h3 className="text-h4 font-semibold text-text-primary border-b border-border-default pb-2">
                Shop / Company Information
              </h3>

              <Input
                id="shopName"
                name="shopName"
                label="Shop Name"
                required
                placeholder="Main Street Store"
                value={form.shopName}
                onChange={onChange}
              />

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <Input
                  id="shopPhone"
                  name="shopPhone"
                  type="tel"
                  label="Phone Number"
                  placeholder="+254 700 000 000"
                  value={form.shopPhone}
                  onChange={onChange}
                />

                <Input
                  id="shopAddress"
                  name="shopAddress"
                  label="Business Address"
                  placeholder="Nairobi, Kenya"
                  value={form.shopAddress}
                  onChange={onChange}
                />
              </div>
            </div>

            {/* Mandatory Consent Agreements */}
            <div className="space-y-3 pt-2">
              <Checkbox
                id="agreeTerms"
                name="agreeTerms"
                checked={agreeTerms}
                onChange={onAgreeTermsChange}
                error={fieldErrors.agreeTerms}
                label={
                  <span>
                    I have read and agree to the{' '}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setActiveLegalModal('terms');
                      }}
                      className="text-primary hover:underline font-medium inline cursor-pointer text-left focus:outline-none focus:ring-1 focus:ring-primary rounded-xs"
                    >
                      Terms of Service
                    </button>
                  </span>
                }
              />

              <Checkbox
                id="agreePrivacy"
                name="agreePrivacy"
                checked={agreePrivacy}
                onChange={onAgreePrivacyChange}
                error={fieldErrors.agreePrivacy}
                label={
                  <span>
                    I acknowledge the{' '}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setActiveLegalModal('privacy');
                      }}
                      className="text-primary hover:underline font-medium inline cursor-pointer text-left focus:outline-none focus:ring-1 focus:ring-primary rounded-xs"
                    >
                      Privacy Policy
                    </button>
                  </span>
                }
              />
            </div>

            {error && (
              <div role="alert" className="rounded-lg bg-danger/10 border border-danger/30 p-4 text-danger text-small font-medium">
                {error}
              </div>
            )}

            <div className="flex items-center justify-between pt-4 border-t border-border-default">
              <Button
                type="button"
                variant="ghost"
                onClick={() => navigate('/login')}
              >
                Back to login
              </Button>

              <Button
                type="submit"
                variant="primary"
                size="lg"
                loading={loading}
              >
                Create Account
              </Button>
            </div>
          </form>
        </Card>

        <LegalModal
          isOpen={Boolean(activeLegalModal)}
          onClose={() => setActiveLegalModal(null)}
          type={activeLegalModal}
          onAccept={(type) => {
            if (type === 'terms') {
              setAgreeTerms(true);
              if (fieldErrors.agreeTerms) setFieldErrors((prev) => ({ ...prev, agreeTerms: null }));
            } else if (type === 'privacy') {
              setAgreePrivacy(true);
              if (fieldErrors.agreePrivacy) setFieldErrors((prev) => ({ ...prev, agreePrivacy: null }));
            }
          }}
        />
      </div>
    </div>
  )
}
