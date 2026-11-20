import React, { Suspense } from 'react';
import { safeLazy } from '../utils/safeLazy';
import { useSelector } from 'react-redux';
import { isManagerTier } from '../utils/roles';
import Spinner from './ui/Spinner';

const AdminSales = safeLazy(() => import('../pages/AdminSales'));
const MySales = safeLazy(() => import('../pages/MySales'));

const SalesRouter = () => {
  const { user } = useSelector((state) => state.auth);
  return isManagerTier(user?.role) ? (
    <Suspense fallback={<Spinner />}>
      <AdminSales />
    </Suspense>
  ) : (
    <Suspense fallback={<Spinner />}>
      <MySales />
    </Suspense>
  );
};

export default SalesRouter;
