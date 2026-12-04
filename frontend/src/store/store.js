import { configureStore } from '@reduxjs/toolkit';
import { combineReducers } from '@reduxjs/toolkit';
import authReducer, { refreshMyPermissions } from './slices/authSlice';
import shopReducer from './slices/shopSlice';
import billingReducer from './slices/billingSlice';
import { registerPermissionRefreshHandler } from '../services/api';

const rootReducer = combineReducers({
  auth: authReducer,
  shop: shopReducer,
  billing: billingReducer,
});

export const store = configureStore({
  reducer: rootReducer,
  middleware: (getDefaultMiddleware) =>
    getDefaultMiddleware({
      serializableCheck: false,
    }),
  // Safely determine production mode without assuming `process` exists in the runtime.
  devTools: !(typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'production'),
});

registerPermissionRefreshHandler(() => store.dispatch(refreshMyPermissions()));

export default store;