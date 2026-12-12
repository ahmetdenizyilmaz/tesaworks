import React, { useEffect } from 'react';
import { ArrowUpCircle } from 'lucide-react';
import { SystemResources } from './SystemResources';
import { UsageSummary } from './UsageSummary';
import { BUILD_LABEL, buildDateLabel } from '../../lib/buildInfo';
import { UPDATE_INTERVAL_MS, useMainUpdates, updateMessage } from '../../lib/mainUpdates';
import './statusbar.css';

interface StatusBarProps {
  onNewInstance?: () => void;
  onUsageClick?: () => void;
  onAbout?: () => void;
}

export const StatusBar: React.FC<StatusBarProps> = ({ onNewInstance, onUsageClick, onAbout }) => {
  const update = useMainUpdates(s => s.result);
  const check = useMainUpdates(s => s.check);
  useEffect(() => {
    const startup = window.setTimeout(check, 1500);
    const interval = window.setInterval(check, UPDATE_INTERVAL_MS);
    return () => { window.clearTimeout(startup); window.clearInterval(interval); };
  }, [check]);
  return (
    <div className="status-bar">
      <div className="status-bar-left">
        {onNewInstance && (
          <button
            className="status-bar-add-btn"
            onClick={onNewInstance}
            title="New instance (Ctrl+N)"
          >
            +
          </button>
        )}
        <SystemResources />
      </div>
      <div className="status-bar-right">
        <UsageSummary onUsageClick={onUsageClick} />
        {update?.kind === 'available' && onAbout && (
          <button className="status-main-update" onClick={onAbout} title={updateMessage(update)} aria-label="View changes on GitHub main">
            <ArrowUpCircle size={14} aria-hidden="true" /><span>Main updated</span>
          </button>
        )}
        <span
          className="status-bar-version"
          title={`Built ${buildDateLabel()}`}
        >
          {BUILD_LABEL}
        </span>
      </div>
    </div>
  );
};
