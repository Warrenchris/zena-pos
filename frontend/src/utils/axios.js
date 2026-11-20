import axios from 'axios';

const envUrl = import.meta.env?.VITE_API_URL;
const isNative = typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.());
const PRODUCTION_API_URL = 'https://zena-pos.onrender.com';
const defaultUrl = isNative ? PRODUCTION_API_URL : 'http://localhost:3000';
const resolvedBaseUrl = (!envUrl || (isNative && envUrl.includes('localhost'))) ? defaultUrl : envUrl;

// Create axios instance with custom config
const instance = axios.create({
  baseURL: resolvedBaseUrl,
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  },
  timeout: 15000, // 15 seconds
});

// Add a request interceptor
instance.interceptors.request.use(
  (config) => {
    // Get token from localStorage
    const token = localStorage.getItem('token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

// Add a response interceptor
instance.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401) {
      // Handle unauthorized access
      localStorage.removeItem('token');
      window.location.href = '/login';
    }
    return Promise.reject(error);
  }
);

export default instance;