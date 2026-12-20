import React from 'react';
import { motion } from 'motion/react';
import { Sparkles } from 'lucide-react';
import { Home, Search, Library } from '../common/ThemeIcons.js';
import { useApp } from '../../context/AppContext.js';
import { useAiSettings } from '../../lib/aiSettings.js';
import { activeNavigationTab } from '../../lib/navigation.js';

export const MobileNavBar: React.FC = () => {
  const { route, navigate } = useApp();
  const { enabled: aiEnabled } = useAiSettings();
  const activeTab = activeNavigationTab(route);

  interface NavItem {
    type: 'home' | 'search' | 'library' | 'chat';
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: string;
  }

  const items: NavItem[] = [
    { type: 'home', label: 'Home', icon: Home },
    { type: 'search', label: 'Search', icon: Search },
    { type: 'library', label: 'Library', icon: Library },
  ];

  if (aiEnabled) items.push({ type: 'chat', label: 'AI Chat', icon: Sparkles });

  return (
    <nav
      id="mobile-bottom-nav"
      aria-label="Main navigation"
      className="mobile-bottom-nav md:hidden flex items-center justify-around px-2 select-none"
    >
      {items.map((item) => {
        const Icon = item.icon;
        const isActive = activeTab === item.type;
        return (
          <motion.button
            key={item.type}
            onClick={() => navigate({ type: item.type })}
            aria-current={isActive ? 'page' : undefined}
            whileTap={{ scale: 0.92 }}
            className={`mobile-nav-item relative flex flex-col items-center justify-center rounded-xl ${
              isActive ? 'text-blue-400 font-semibold' : 'text-zinc-500 hover:text-white'
            }`}
          >
            {isActive && <motion.span aria-hidden="true" className="nav-active-pill" layoutId="mobile-active-tab" transition={{ type: 'spring', stiffness: 420, damping: 34 }} />}
            <div className="relative">
              <Icon className="w-5 h-5" />
              {item.badge && (
                <span className="absolute -top-1 -right-2.5 px-1 py-0.2 text-[9px] font-mono rounded-full bg-blue-500 text-white font-bold shadow-[0_0_6px_rgba(59,130,246,0.6)]">
                  {item.badge}
                </span>
              )}
            </div>
            <span className="relative text-[10px] mt-1">{item.label}</span>
          </motion.button>
        );
      })}
    </nav>
  );
};
