import { useEffect } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import ProjectSidebar from '../projects/ProjectSidebar';
import { ARKANUM_ICON } from '../../lib/arkanum-icons';
import {
  ARKANUM_LABEL_KEY,
  ARKANUM_ROOT,
  ARKANUM_SECTIONS,
  arkanumSectionFor,
  isArkanumCanvas,
  rememberArkanumSection,
} from '../../lib/arkanum';

const NO_MORE: readonly string[] = [];

/** Sidebar + page for the Arkanum routes (desktop only; mobile uses the top menu). */
export default function ArkanumLayout() {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const active = arkanumSectionFor(pathname) ?? ARKANUM_SECTIONS[0];
  const canvas = isArkanumCanvas(pathname);

  useEffect(() => { rememberArkanumSection(active); }, [active]);

  const groups = [{
    label: t('nav.arkanum'),
    items: ARKANUM_SECTIONS.map((key) => ({ key, label: t(ARKANUM_LABEL_KEY[key]) })),
  }];

  return (
    <div className="flex gap-6">
      <div className="hidden md:block">
        {/* Remount when entering/leaving the canvas so its collapsed start applies. */}
        <ProjectSidebar
          key={canvas ? 'canvas' : 'pages'}
          groups={groups}
          activeTab={active}
          onSelect={(key) => { void navigate(ARKANUM_ROOT[key]); }}
          icons={ARKANUM_ICON}
          moreKeys={NO_MORE}
          storageKey="dg.arkanumSidebar"
          searchable={false}
          initialCollapsed={canvas ? true : undefined}
        />
      </div>
      <div className="flex-1 min-w-0">
        <Outlet />
      </div>
    </div>
  );
}
