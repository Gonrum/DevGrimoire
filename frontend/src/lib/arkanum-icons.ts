import { Repeat, Workflow, Telescope, Blocks } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ArkanumSection } from './arkanum';

export const ARKANUM_ICON: Record<ArkanumSection, LucideIcon> = {
  recurring: Repeat,
  workflows: Workflow,
  research: Telescope,
  stacks: Blocks,
};
