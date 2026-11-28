import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/manrope/400.css';
import '@fontsource/manrope/500.css';
import '@fontsource/manrope/600.css';
import '@fontsource/dm-sans/600.css';
import '@fontsource/manrope/700.css';
import '@fontsource/manrope/800.css';
import '@fontsource/dm-sans/400.css';
import '@fontsource/dm-sans/500.css';
import '@fontsource/dm-sans/700.css';
import '@fontsource/noto-sans-arabic/400.css';
import '@fontsource/noto-sans-arabic/700.css';
import App from './app/App.jsx';
// Keep route styles in their reviewed cascade even when the corresponding JS
// arrives later. Late survey styles otherwise override the mobile workspace shell.
import './features/approved-ui/product/overview-empty.css';
import './features/approved-ui/product/overview-controls.css';
import './features/approved-ui/product/feedback-screens.css';
import './features/approved-ui/product/action-evidence.css';
import './features/approved-ui/product/overview-scope.css';
import './features/approved-ui/product/analytics/analytics.css';
import './features/approved-ui/product/assistant.css';
import './features/approved-ui/product/preview/figma-preview.css';
import './features/approved-ui/surveys/figma-surveys.css';
import './features/approved-ui/surveys/surveys.css';
import './features/approved-ui/styles/app.css';
import './features/approved-ui/styles/site-chrome.css';
import './features/approved-ui/styles/review.css';
import './features/approved-ui/styles/mobile-workspace.css';
import './features/approved-ui/styles/tablet-workspace.css';
import './features/approved-ui/styles/account-controls.css';
import './features/analytics/analytics-report.css';
import './features/approved-ui/product/designs/overview-additions.css';
import './features/approved-ui/features/workspace/workspace.css';
import './styles/integration.css';
createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
