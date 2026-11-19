import { useEffect, useMemo, useRef, useState } from 'react';
import { useSelector } from 'react-redux';
import { useNavigate } from 'react-router-dom';
import { 
  PlusIcon,
  PencilIcon,
  TrashIcon,
  UserGroupIcon,
  MagnifyingGlassIcon,
  ChartBarIcon,
  ClockIcon,
  EyeIcon,
  SparklesIcon,
  ExclamationTriangleIcon
} from '@heroicons/react/24/outline';
import { employeesAPI, reportsAPI, activityAPI, usersAPI } from '../services/api';
import EmployeeDetailsCard from '../components/EmployeeDetailsCard';
import useCurrency from '../hooks/useCurrency';
import { useToast } from '../components/Toast';
import { useQuota } from '../hooks/useEntitlement';
import PageHeader from '../components/ui/PageHeader';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Input from '../components/ui/Input';
import Table from '../components/ui/Table';
import Badge from '../components/ui/Badge';
import Modal from '../components/ui/Modal';

export default function Employees() {
  const navigate = useNavigate();
  const { format: formatCurrency } = useCurrency();
  const { allowed: hasUserQuota, current: userCount, limit: userLimit, loading: quotaLoading } = useQuota('users');
  const isUserLocked = !quotaLoading && !hasUserQuota;
  const userLockReason = !hasUserQuota
    ? `Staff limit reached (${userCount}/${userLimit}). Upgrade to add more.`
    : null;

  const toast = useToast();
  const showToast = (type, message, title) => {
    if (toast?.showToast) {
      toast.showToast({ type, message, title: title || (type === 'error' ? 'Error' : 'Notification') });
    }
  };
  const { user } = useSelector((state) => state.auth);
  const [employees, setEmployees] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [modalError, setModalError] = useState('');
  const [quotaError, setQuotaError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [selected, setSelected] = useState(null);

  const [formOpen, setFormOpen] = useState(false);
  const [activeTab, setActiveTab] = useState('list');
  const [employeeStats, setEmployeeStats] = useState([]);
  const [activity, setActivity] = useState([]);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({
    firstName: '',
    lastName: '',
    email: '',
    phone: '',
    position: '',
    status: 'active',
    hireDate: new Date().toISOString().slice(0, 10),
    shopId: user?.shop?.id,
    password: '',
    salary: ''
  });

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = async () => {
    try {
      setLoading(true);
      setError(null);
      const [empRes, userRes] = await Promise.all([
        employeesAPI.getAll().catch(() => ({ data: [] })),
        usersAPI.getAll().catch(() => ({ data: [] }))
      ]);
      if (!mountedRef.current) return;
      
      const empList = Array.isArray(empRes.data) ? empRes.data : [];
      const userList = Array.isArray(userRes.data) ? userRes.data : [];

      const empEmails = new Set(empList.map(e => e.email?.toLowerCase()).filter(Boolean));
      
      // NOTE: Bug documented for future reference:
      // Position casing mismatch: `u.role` is capitalized here ('Admin' vs lowercase select option values),
      // whereas the employee edit form select options expect lowercase values ('admin', 'cashier').
      // Since editing of User-tier accounts is disabled below, this is currently benign,
      // but should be normalized if User editing is ever re-introduced.
      const formattedUsers = userList
        .filter(u => !empEmails.has(u.email?.toLowerCase()))
        .map(u => ({
          id: u.id,
          firstName: u.name ? u.name.split(' ')[0] : 'User',
          lastName: u.name && u.name.split(' ').length > 1 ? u.name.split(' ').slice(1).join(' ') : '',
          email: u.email,
          phone: '-',
          position: u.role ? u.role.charAt(0).toUpperCase() + u.role.slice(1) : 'Staff',
          status: u.active ? 'active' : 'inactive',
          hireDate: u.createdAt,
          salary: 0,
          isUserAccount: true
        }));

      setEmployees([...empList, ...formattedUsers]);
    } catch (e) {
      if (!mountedRef.current) return;
      setError(e?.response?.data?.error || 'Failed to load employee data. Please try again.');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const loadEmployeeStats = async () => {
    try {
      const res = await reportsAPI.employeeSales();
      if (!mountedRef.current) return;
      const rows = Array.isArray(res.data?.data)
        ? res.data.data
        : Array.isArray(res.data?.rows)
          ? res.data.rows
          : Array.isArray(res.data)
            ? res.data
            : [];
      if (Array.isArray(rows)) setEmployeeStats(rows);
    } catch (_) {}
  };

  const loadActivity = async () => {
    try {
      const res = await activityAPI.getAll({ limit: 100 });
      if (!mountedRef.current) return;
      if (Array.isArray(res.data)) setActivity(res.data);
    } catch (_) {}
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return employees
      .filter(e => (statusFilter === 'all' ? true : e.status === statusFilter))
      .filter(e =>
        !q ? true :
        [e.firstName, e.lastName, e.email, e.phone, e.position]
          .filter(Boolean)
          .some(v => String(v).toLowerCase().includes(q))
      );
  }, [employees, query, statusFilter]);

  const handleCloseModal = () => {
    if (saving) return;
    setFormOpen(false);
    setQuotaError(null);
    setModalError('');
  };

  const handleFormChange = (field, value) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    if (modalError) setModalError('');
    if (quotaError) setQuotaError(null);
  };

  const openCreate = () => {
    if (isUserLocked) {
      navigate('/billing');
      return;
    }
    setEditing(null);
    setQuotaError(null);
    setModalError('');
    setForm({
      firstName: '', lastName: '', email: '', phone: '', position: '',
      status: 'active', hireDate: new Date().toISOString().slice(0, 10), salary: '',
      shopId: user?.shop?.id, password: ''
    });
    setFormOpen(true);
  };

  const openEdit = (emp) => {
    if (emp?.isUserAccount) return;
    setEditing(emp);
    setQuotaError(null);
    setModalError('');
    setForm({
      firstName: emp.firstName || '',
      lastName: emp.lastName || '',
      email: emp.email || '',
      phone: emp.phone || '',
      position: emp.position || '',
      status: emp.status || 'active',
      hireDate: emp.hireDate ? String(emp.hireDate).slice(0, 10) : new Date().toISOString().slice(0, 10),
      salary: emp.salary != null ? String(emp.salary) : '',
      shopId: emp.shopId || user?.shop?.id,
      password: ''
    });
    setFormOpen(true);
  };

  const save = async (e) => {
    e.preventDefault();
    setModalError('');
    setQuotaError(null);
    try {
      setSaving(true);
      const payload = {
        ...form,
        salary: Number(form.salary)
      };
      if (editing) {
        await employeesAPI.update(editing.id, payload);
        showToast('success', 'Employee profile updated successfully.', 'Staff Updated');
      } else {
        await employeesAPI.create(payload);
        showToast('success', 'New employee registered successfully.', 'Staff Created');
      }
      if (!mountedRef.current) return;
      handleCloseModal();
      await load();
    } catch (err) {
      const errData = err?.response?.data;
      const isQuotaExceeded =
        errData?.code === 'QUOTA_EXCEEDED' ||
        (err?.response?.status === 403 && errData?.code === 'QUOTA_EXCEEDED');

      if (isQuotaExceeded) {
        setQuotaError({
          message:
            errData?.error ||
            'Staff user limit reached for your current plan. Upgrade required.',
          currentPlan: errData?.currentPlan,
          requiredPlan: errData?.requiredPlan,
          limit: errData?.limit,
          current: errData?.current,
        });
      } else {
        setModalError(
          errData?.error ||
          err?.message ||
          'Failed to save employee. Please check your input and try again.'
        );
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const remove = async (emp) => {
    if (emp?.isUserAccount) return;
    if (!window.confirm(`Delete ${emp.firstName} ${emp.lastName}?`)) return;
    try {
      await employeesAPI.delete(emp.id);
      await load();
    } catch (e) {
      setError(e?.response?.data?.error || 'Failed to delete employee');
    }
  };

  const columns = [
    {
      key: 'name',
      label: 'Employee Name',
      render: (_, emp) => (
        <div 
          className="cursor-pointer hover:opacity-80 group"
          onClick={() => setSelected(emp)}
        >
          <div className="flex items-center gap-2">
            <span className={`font-semibold text-body group-hover:text-primary group-hover:underline relative after:content-[''] after:absolute after:-inset-x-2 after:-inset-y-3 ${
              emp.isUserAccount ? 'text-text-secondary' : 'text-text-primary'
            }`}>
              {emp.firstName} {emp.lastName}
            </span>
            {emp.isUserAccount && (
              <Badge variant="neutral" size="sm">User Account</Badge>
            )}
          </div>
          <div className="text-caption text-text-muted">{emp.position || 'Staff'}</div>
        </div>
      )
    },
    {
      key: 'email',
      label: 'Email & Contact',
      render: (val, emp) => (
        <div>
          <div className="text-small font-medium text-text-primary">{val}</div>
          <div className="text-caption text-text-muted">{emp.phone || '-'}</div>
        </div>
      )
    },
    {
      key: 'status',
      label: 'Status',
      render: (val) => (
        <Badge variant={val === 'active' ? 'success' : 'neutral'}>
          {val}
        </Badge>
      )
    },
    {
      key: 'hireDate',
      label: 'Hire Date',
      render: (val) => <span className="text-small text-text-secondary">{new Date(val).toLocaleDateString()}</span>
    },
    {
      key: 'salary',
      label: 'Salary',
      render: (val) => <span className="font-bold text-primary">{formatCurrency(Number(val))}</span>
    },
    {
      key: 'actions',
      label: 'Actions',
      render: (_, emp) => (
        <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          <button
            onClick={() => setSelected(emp)}
            className="touch-target inline-flex items-center justify-center p-2.5 rounded-lg text-text-muted hover:text-text-primary hover:bg-surface-2 transition-colors"
            title="View Employee Profile"
          >
            <EyeIcon className="h-4 w-4" />
          </button>
          <button
            onClick={() => !emp.isUserAccount && openEdit(emp)}
            disabled={emp.isUserAccount}
            className={`min-h-[40px] min-w-[40px] p-2 rounded-lg transition-colors ${
              emp.isUserAccount
                ? 'text-text-muted/40 cursor-not-allowed opacity-50'
                : 'text-text-muted hover:text-text-primary hover:bg-surface-2'
            }`}
            title={emp.isUserAccount ? "User accounts cannot be edited from staff roster" : "Edit Employee"}
          >
            <PencilIcon className="h-4 w-4" />
          </button>
          <button
            onClick={() => !emp.isUserAccount && remove(emp)}
            disabled={emp.isUserAccount}
            className={`min-h-[40px] min-w-[40px] p-2 rounded-lg transition-colors ${
              emp.isUserAccount
                ? 'text-text-muted/40 cursor-not-allowed opacity-50'
                : 'text-danger hover:bg-danger/10'
            }`}
            title={emp.isUserAccount ? "User accounts cannot be deleted from staff roster" : "Delete Employee"}
          >
            <TrashIcon className="h-4 w-4" />
          </button>
        </div>
      )
    }
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Employee Management"
        description="Manage staff accounts, roles, salaries, and performance activity."
        primaryAction={{
          label: (
            <span className="flex items-center gap-2" title={userLockReason || 'Add Employee'}>
              <span>Add Employee</span>
              {isUserLocked && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400">
                  <SparklesIcon className="h-3 w-3" />
                  Upgrade
                </span>
              )}
            </span>
          ),
          icon: PlusIcon,
          onClick: isUserLocked ? () => navigate('/billing') : openCreate
        }}
        secondaryActions={
          <div className="flex w-full flex-wrap items-center gap-1.5 bg-surface-2/60 p-1 rounded-xl border border-border-default sm:w-auto sm:gap-2">
            <button
              onClick={() => setActiveTab('list')}
              className={`min-h-[44px] flex-1 px-3 py-2 text-small font-semibold rounded-lg transition-colors sm:flex-none ${
                activeTab === 'list' ? 'bg-surface text-primary shadow-2xs' : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              Staff Roster
            </button>
            <button
              onClick={() => { setActiveTab('analytics'); loadEmployeeStats(); }}
              className={`min-h-[44px] flex-1 px-3 py-2 text-small font-semibold rounded-lg transition-colors sm:flex-none ${
                activeTab === 'analytics' ? 'bg-surface text-primary shadow-2xs' : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              Performance
            </button>
            <button
              onClick={() => { setActiveTab('activity'); loadActivity(); }}
              className={`min-h-[44px] flex-1 px-3 py-2 text-small font-semibold rounded-lg transition-colors sm:flex-none ${
                activeTab === 'activity' ? 'bg-surface text-primary shadow-2xs' : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              Activity Log
            </button>
          </div>
        }
      />

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-danger/10 border border-danger/30 text-danger text-small">
          {error}
        </div>
      )}

      {/* Staff Roster Tab */}
      {activeTab === 'list' && (
        <>
          <Card variant="default" className="p-4">
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="flex-1">
                <Input
                  type="search"
                  placeholder="Search employees by name, email, or position..."
                  value={query}
                  onChange={(e) => { setQuery(e.target.value); setPage(1); }}
                  leftIcon={MagnifyingGlassIcon}
                />
              </div>
              <div className="sm:w-48">
                <select
                  value={statusFilter}
                  onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-surface border border-border-default text-text-primary text-body focus:ring-2 focus:ring-primary/30"
                >
                  <option value="all">All Statuses</option>
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                </select>
              </div>
            </div>
          </Card>

          <Table
            columns={columns}
            data={filtered.slice((page - 1) * pageSize, page * pageSize)}
            loading={loading}
            emptyTitle="No Employees Found"
            emptyDescription="Click 'New Employee' to add team members to your store roster."
            onSelectRow={(id) => {
              const emp = employees.find(e => e.id === id);
              if (emp) setSelected(emp);
            }}
            pagination={{
              currentPage: page,
              totalPages: Math.ceil(filtered.length / pageSize) || 1,
              totalItems: filtered.length,
              pageSize,
              onPageChange: (p) => setPage(p)
            }}
          />
        </>
      )}

      {/* Performance Analytics Tab */}
      {activeTab === 'analytics' && (
        <Card variant="default">
          <Card.Header title="Sales Performance by Employee" subtitle="Total completed transactions and revenue generated per staff member" />
          <Card.Body>
            <div className="overflow-x-auto scrollbar-thin">
              <table className="w-full min-w-[680px] text-left text-body">
                <thead className="bg-surface-2/60 text-text-secondary text-caption font-semibold uppercase tracking-wider border-b border-border-default">
                  <tr>
                    <th className="p-4">Employee</th>
                    <th className="p-4">Transactions</th>
                    <th className="p-4">Total Revenue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-default">
                  {employeeStats.length === 0 ? (
                    <tr>
                      <td colSpan="3" className="p-8 text-center text-text-muted">No sales analytics logged for employees yet.</td>
                    </tr>
                  ) : (
                    employeeStats.map((r, i) => (
                      <tr 
                        key={i} 
                        className="hover:bg-surface-2/60 transition-colors cursor-pointer group"
                        onClick={() => setSelected({ 
                          id: r.performerId, 
                          firstName: r.performerName || 'Staff', 
                          lastName: '',
                          position: r.role || 'Staff'
                        })}
                        title="Click to view full sales performance profile"
                      >
                        <td className="p-4 font-semibold text-text-primary flex items-center gap-2 group-hover:text-primary group-hover:underline relative after:content-[''] after:absolute after:-inset-x-2 after:-inset-y-3">
                          <span>{r.performerName || r.name || 'Staff Member'}</span>
                          {r.role && <Badge variant="primary">{r.role}</Badge>}
                        </td>
                        <td className="p-4 text-text-secondary">{r.totalSales ?? r.sales ?? 0}</td>
                        <td className="p-4 font-bold text-primary">{formatCurrency(Number(r.totalRevenue ?? r.revenue ?? 0))}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </Card.Body>
        </Card>
      )}

      {/* Activity Log Tab */}
      {activeTab === 'activity' && (
        <Card variant="default">
          <Card.Header title="Recent Staff Audit Log" subtitle="Real-time record of operational actions and system updates" />
          <Card.Body>
            <div className="space-y-3">
              {activity.length === 0 ? (
                <p className="text-center py-8 text-text-muted">No activity logs recorded yet.</p>
              ) : (
                activity.map((a) => (
                  <div key={a.id} className="p-3.5 rounded-xl border border-border-default bg-surface-2/30 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <p className="text-small font-semibold text-text-primary">
                        {a.action} {a.entity ? `on ${a.entity}` : ''} {a.entityId ? `#${a.entityId}` : ''}
                      </p>
                      <p className="text-caption text-text-muted mt-0.5">
                        by {a.User?.name || a.userId} • {new Date(a.createdAt).toLocaleString()}
                      </p>
                    </div>
                    {a.metadata && (
                      <pre className="text-caption font-mono p-2 rounded-lg bg-surface border border-border-default text-text-secondary w-full max-w-full overflow-x-auto whitespace-pre-wrap break-words sm:max-w-xs">
                        {JSON.stringify(a.metadata)}
                      </pre>
                    )}
                  </div>
                ))
              )}
            </div>
          </Card.Body>
        </Card>
      )}

      {/* Create / Edit Employee Modal */}
      <Modal
        isOpen={formOpen}
        onClose={handleCloseModal}
        title={editing ? 'Edit Employee Account' : 'Register New Employee'}
        description="Fill in staff profile details and access permissions."
      >
        <form onSubmit={save} className="space-y-4">
          {/* Quota Exceeded Alert Banner */}
          {quotaError && (
            <div
              role="alert"
              className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-400 space-y-2"
            >
              <div className="flex items-start gap-2.5">
                <SparklesIcon className="h-5 w-5 shrink-0 mt-0.5 text-amber-500" />
                <div className="flex-1">
                  <div className="flex items-center justify-between">
                    <h4 className="text-small font-bold text-amber-700 dark:text-amber-300">
                      Staff Limit Reached {quotaError.limit ? `(${quotaError.limit} max)` : ''}
                    </h4>
                    {quotaError.requiredPlan && (
                      <span className="text-caption font-semibold px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-800 dark:text-amber-200 uppercase tracking-wide">
                        Requires {quotaError.requiredPlan}
                      </span>
                    )}
                  </div>
                  <p className="text-caption mt-1 leading-relaxed font-medium">
                    {quotaError.message}
                  </p>
                  <div className="mt-3 flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        handleCloseModal();
                        navigate('/billing');
                      }}
                    >
                      Upgrade Plan
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* In-Modal General Error Banner */}
          {modalError && (
            <div
              role="alert"
              className="p-3.5 rounded-xl bg-danger/10 border border-danger/30 text-danger text-small flex items-start gap-2.5"
            >
              <ExclamationTriangleIcon className="h-5 w-5 shrink-0 mt-0.5 text-danger" />
              <span className="font-medium">{modalError}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input
              label="First Name"
              required
              disabled={saving}
              value={form.firstName}
              onChange={(e) => handleFormChange('firstName', e.target.value)}
              placeholder="First name"
            />
            <Input
              label="Last Name"
              required
              disabled={saving}
              value={form.lastName}
              onChange={(e) => handleFormChange('lastName', e.target.value)}
              placeholder="Last name"
            />
          </div>

          <Input
            label="Email Address"
            type="email"
            required
            disabled={saving}
            value={form.email}
            onChange={(e) => handleFormChange('email', e.target.value)}
            placeholder="employee@zana.com"
          />

          <Input
            label="Password"
            type="password"
            required={!editing}
            disabled={saving}
            value={form.password}
            onChange={(e) => handleFormChange('password', e.target.value)}
            placeholder={editing ? 'Leave blank to keep existing password' : 'Enter account password'}
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input
              label="Phone Number"
              type="tel"
              disabled={saving}
              value={form.phone}
              onChange={(e) => handleFormChange('phone', e.target.value)}
              placeholder="+254 700 000000"
            />
            <div>
              <label className="block text-small font-semibold text-text-primary mb-1.5">Position Role</label>
              <select
                required
                disabled={saving}
                value={form.position}
                onChange={(e) => handleFormChange('position', e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl bg-surface border border-border-default text-text-primary text-body focus:ring-2 focus:ring-primary/30"
              >
                <option value="">Select a position</option>
                <option value="cashier">Cashier</option>
                <option value="manager">Manager</option>
                {user?.orgRole === 'owner' && <option value="admin">Administrator</option>}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-small font-semibold text-text-primary mb-1.5">Status</label>
              <select
                disabled={saving}
                value={form.status}
                onChange={(e) => handleFormChange('status', e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl bg-surface border border-border-default text-text-primary text-body focus:ring-2 focus:ring-primary/30"
              >
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
              </select>
            </div>
            <Input
              label="Hire Date"
              type="date"
              required
              disabled={saving}
              value={form.hireDate}
              onChange={(e) => handleFormChange('hireDate', e.target.value)}
            />
            <Input
              label="Salary"
              type="number"
              step="0.01"
              required
              disabled={saving}
              value={form.salary}
              onChange={(e) => handleFormChange('salary', e.target.value)}
              placeholder="0.00"
            />
          </div>

          <div className="flex flex-col-reverse gap-2 pt-4 border-t border-border-default sm:flex-row sm:justify-end sm:gap-3">
            <Button className="w-full min-h-[44px] sm:w-auto" variant="outline" type="button" onClick={handleCloseModal} disabled={saving}>
              Cancel
            </Button>
            <Button className="w-full min-h-[44px] sm:w-auto" variant="primary" type="submit" loading={saving} disabled={saving}>
              {editing ? 'Update Employee' : 'Create Employee'}
            </Button>
          </div>
        </form>
      </Modal>

      <EmployeeDetailsCard employee={selected} onClose={() => setSelected(null)} />
    </div>
  );
}
