import React, { useEffect, useMemo, useState, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { categoriesAPI, productsAPI } from '../services/api'
import { useToast } from '../components/Toast'
import {
  PhotoIcon,
  ArrowLeftIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/24/outline'
import Calendar from 'react-calendar'
import { format, parseISO } from 'date-fns'
import 'react-calendar/dist/Calendar.css'

const initialForm = {
  name: '',
  sku: '',
  barcode: '',
  description: '',
  price: '',
  cost: '',
  stockQuantity: '0',
  reorderPoint: '10',
  CategoryId: '',
  taxCategory: 'standard',
  expirationDate: 'never',
  weightGrams: ''
}

export default function CreateProduct() {
  const navigate = useNavigate()
  const { showToast } = useToast()
  const [form, setForm] = useState(initialForm)
  const [categories, setCategories] = useState([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [imageFile, setImageFile] = useState(null)
  const [imagePreview, setImagePreview] = useState('')
  const [showCalendar, setShowCalendar] = useState(false)
  const calendarRef = useRef(null)

  useEffect(() => {
    let mounted = true
    setLoading(true)
    categoriesAPI.getAll()
      .then((res) => {
        if (!mounted) return
        setCategories(res.data || [])
      })
      .catch((err) => {
        if (!mounted) return
        setError(err)
        showToast({
          type: 'error',
          title: 'Error',
          message: 'Failed to load categories. Please try again.'
        })
      })
      .finally(() => {
        if (mounted) setLoading(false)
      })
    return () => { mounted = false }
  }, [])

  const canSubmit = useMemo(() => {
    return (
      form.name.trim() &&
      form.sku.trim() &&
      form.price !== '' &&
      form.cost !== '' &&
      form.stockQuantity !== '' &&
      form.reorderPoint !== '' &&
      form.CategoryId
    )
  }, [form])

  const onChange = (e) => {
    const { name, value } = e.target
    setForm((f) => ({ ...f, [name]: value }))
  }

  const onCategoryChange = (e) => {
    const catId = e.target.value
    const selectedCat = categories.find(c => String(c.id) === String(catId))
    setForm((f) => ({
      ...f,
      CategoryId: catId,
      ...(selectedCat?.taxCategory ? { taxCategory: selectedCat.taxCategory } : {})
    }))
  }

  // click outside to close calendar
  useEffect(() => {
    function handleClick(e) {
      if (calendarRef.current && !calendarRef.current.contains(e.target)) {
        setShowCalendar(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  const onImageChange = (e) => {
    const file = e.target.files?.[0]
    setImageFile(file || null)
    if (file) {
      const url = URL.createObjectURL(file)
      setImagePreview(url)
    } else {
      setImagePreview('')
    }
  }

  const onSubmit = async (e) => {
    e.preventDefault()
    if (!canSubmit) return
    setLoading(true)
    setError(null)

    try {
      // Backend does not handle file uploads yet; image is optional preview-only.
      // If needed later, we can extend backend to accept multipart/form-data.
      const payload = {
        name: form.name.trim(),
        sku: form.sku.trim(),
        barcode: form.barcode.trim() || undefined,
        description: form.description.trim() || undefined,
        price: parseFloat(form.price),
        cost: parseFloat(form.cost),
        stockQuantity: parseInt(form.stockQuantity, 10),
        reorderPoint: parseInt(form.reorderPoint, 10),
        categoryId: parseInt(form.CategoryId || form.categoryId, 10),
        CategoryId: parseInt(form.CategoryId || form.categoryId, 10),
        ...(form.expirationDate && form.expirationDate !== 'never' ? { expirationDate: form.expirationDate } : {}),
        ...(form.weightGrams !== '' ? { weightGrams: parseInt(form.weightGrams, 10) } : {})
      }

      await productsAPI.create(payload)
      navigate('/products')
    } catch (err) {
      const message = err?.response?.data?.error || err?.message || 'Failed to create product'
      setError(message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="px-4 sm:px-6 py-4 sm:py-6">
      <div className="mb-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-primary">Create Product</h1>
          <p className="text-sm text-text-secondary">Add a new product to your catalog.</p>
        </div>
        <button
          onClick={() => navigate(-1)}
          className="inline-flex items-center gap-2 px-3 py-2 text-sm text-text-primary hover:bg-surface-2 rounded-lg"
        >
          <ArrowLeftIcon className="h-5 w-5" /> Back
        </button>
      </div>

      <form onSubmit={onSubmit} className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Details */}
        <div className="lg:col-span-2 bg-surface border border-border-default rounded-xl p-5">
          <h2 className="text-sm font-semibold text-text-primary mb-4">Product Details</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs text-text-secondary mb-1">Name</label>
              <input name="name" value={form.name} onChange={onChange} className="w-full px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary" />
            </div>
            <div>
              <label className="block text-xs text-text-secondary mb-1">SKU</label>
              <input name="sku" value={form.sku} onChange={onChange} className="w-full px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary" />
            </div>
            <div>
              <label className="block text-xs text-text-secondary mb-1">Barcode (optional)</label>
              <input name="barcode" value={form.barcode} onChange={onChange} className="w-full px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary" />
            </div>
            <div>
              <label className="block text-xs text-text-secondary mb-1">Category</label>
              <select name="CategoryId" value={form.CategoryId} onChange={onCategoryChange} className="w-full px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary">
                <option value="">Select category</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-text-secondary mb-1">Tax Category</label>
              <select name="taxCategory" value={form.taxCategory || 'standard'} onChange={onChange} className="w-full px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary">
                <option value="standard">Standard (16%)</option>
                <option value="zero_rated">Zero-Rated (0%)</option>
                <option value="exempt">Exempt (0%)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-text-secondary mb-1">Price</label>
              <input name="price" type="number" step="0.01" value={form.price} onChange={onChange} className="w-full px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary" />
            </div>
            <div>
              <label className="block text-xs text-text-secondary mb-1">Cost</label>
              <input name="cost" type="number" step="0.01" value={form.cost} onChange={onChange} className="w-full px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary" />
            </div>
          <div>
            <label className="block text-xs text-text-secondary mb-1">Weight (grams)</label>
            <input name="weightGrams" type="number" min="0" step="1" value={form.weightGrams} onChange={onChange} className="w-full px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary" placeholder="e.g. 750" />
          </div>
            <div>
              <label className="block text-xs text-text-secondary mb-1">Stock Quantity</label>
              <input name="stockQuantity" type="number" value={form.stockQuantity} onChange={onChange} className="w-full px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary" />
            </div>
            <div>
              <label className="block text-xs text-text-secondary mb-1">Reorder Point</label>
              <input name="reorderPoint" type="number" value={form.reorderPoint} onChange={onChange} className="w-full px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary" />
            </div>
            <div>
              <label className="block text-xs text-text-secondary mb-1">Expiration Date</label>
              <div className="relative" ref={calendarRef}>
                <div className="flex gap-2">
                  <select
                    value={form.expirationDate === 'never' ? 'never' : 'date'}
                    onChange={(e) => {
                      const mode = e.target.value
                      setForm((f) => ({ ...f, expirationDate: mode === 'never' ? 'never' : '' }))
                      if (mode === 'never') setShowCalendar(false)
                    }}
                    className="px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary"
                  >
                    <option value="never">Never</option>
                    <option value="date">Set date…</option>
                  </select>

                  {/* Read-only input showing dd/mm/yyyy; open calendar on focus/click */}
                  <input
                    type="text"
                    readOnly
                    name="expirationDate"
                    value={
                      form.expirationDate === 'never' || !form.expirationDate
                        ? ''
                        : (() => {
                            try {
                              return format(parseISO(form.expirationDate), 'dd/MM/yyyy')
                            } catch (err) {
                              return form.expirationDate
                            }
                          })()
                    }
                    onClick={() => {
                      if (form.expirationDate !== 'never') setShowCalendar((s) => !s)
                    }}
                    onFocus={() => {
                      if (form.expirationDate !== 'never') setShowCalendar(true)
                    }}
                    placeholder="dd/mm/yyyy"
                    className="flex-1 px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-50 cursor-pointer"
                  />
                </div>

                {/* Calendar popover */}
                {showCalendar && form.expirationDate !== 'never' && (
                  <div className="absolute z-30 mt-2">
                    <Calendar
                      onChange={(date) => {
                        if (!date) return
                        // store as ISO yyyy-MM-dd which backend typically expects
                        const iso = date.toISOString().split('T')[0]
                        setForm((f) => ({ ...f, expirationDate: iso }))
                        setShowCalendar(false)
                      }}
                      value={form.expirationDate ? parseISO(form.expirationDate) : null}
                      className="zena-calendar"
                    />
                  </div>
                )}
              </div>
              <p className="mt-1 text-xs text-text-secondary">Default is "Never"; choose a date to enable.</p>
            </div>
          </div>

          <div className="mt-4">
            <label className="block text-xs text-text-secondary mb-1">Description (optional)</label>
            <textarea name="description" value={form.description} onChange={onChange} rows={4} className="w-full px-3 py-2 rounded-lg bg-surface text-text-primary border border-border-input focus:outline-none focus:ring-2 focus:ring-primary" />
          </div>
        </div>

        {/* Media */}
        <div className="bg-surface border border-border-default rounded-xl p-5">
          <h2 className="text-sm font-semibold text-text-primary mb-4">Product Image (optional)</h2>
          <div className="border border-dashed border-border-input rounded-lg p-4 text-center">
            {imagePreview ? (
              <img src={imagePreview} alt="Preview" className="mx-auto max-h-48 rounded-md" />
            ) : (
              <div className="flex flex-col items-center justify-center text-text-secondary">
                <PhotoIcon className="h-12 w-12 mb-2" />
                <p className="text-xs">Upload an image to help identify the product</p>
              </div>
            )}
            <div className="mt-4">
              <input id="file" type="file" accept="image/*" onChange={onImageChange} className="hidden" />
              <label htmlFor="file" className="inline-block cursor-pointer px-3 py-2 rounded-lg border border-border-input text-sm text-text-primary hover:bg-surface-2">Choose Image</label>
            </div>
          </div>
          <p className="mt-3 text-xs text-text-secondary">Images are optional and currently not uploaded to the server.</p>
        </div>

        {/* Footer actions */}
        <div className="lg:col-span-3 flex items-center justify-end gap-3">
          {error && (
            <div className="flex items-center gap-2 text-danger-text text-sm">
              <ExclamationTriangleIcon className="h-5 w-5" />
              <span>{error}</span>
            </div>
          )}
          <button type="button" onClick={() => navigate('/products')} className="px-4 py-2 rounded-lg border border-border-input text-sm text-text-primary hover:bg-surface-2">Cancel</button>
          <button type="submit" disabled={!canSubmit || loading} className="px-4 py-2 rounded-lg border border-primary/20 text-sm font-medium text-white dark:text-surface bg-primary hover:bg-primary-hover disabled:opacity-60">
            {loading ? 'Saving...' : 'Create Product'}
          </button>
        </div>
      </form>
    </div>
  )
}
