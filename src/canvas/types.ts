// Subsets of the Canvas API objects this application reads. Fields are
// optional wherever Canvas may omit them for a student account.

export interface Course {
  id: number;
  name: string;
  course_code?: string;
  syllabus_body?: string | null;
  html_url?: string;
  updated_at?: string;
}

export interface Assignment {
  id: number;
  course_id: number;
  name: string;
  description?: string | null;
  // For a student, Canvas returns the dates that apply to that student after
  // overrides, so these values can be shown as-is.
  due_at?: string | null;
  unlock_at?: string | null;
  lock_at?: string | null;
  html_url?: string;
  updated_at?: string;
  published?: boolean;
}

// Announcements are discussion topics with the announcement flag.
export interface Announcement {
  id: number;
  title: string;
  message?: string | null;
  html_url?: string;
  posted_at?: string | null;
  locked_for_user?: boolean;
}

export interface Module {
  id: number;
  name: string;
  updated_at?: string;
  state?: string;
}

export interface ModuleItem {
  id: number;
  title: string;
  type: string;
  content_id?: number;
  page_url?: string;
  html_url?: string;
  external_url?: string;
  content_details?: { locked_for_user?: boolean };
}

export interface Page {
  page_id: number;
  url: string;
  title: string;
  body?: string | null;
  html_url?: string;
  updated_at?: string;
  locked_for_user?: boolean;
}

export interface FileInfo {
  id: number;
  display_name: string;
  filename?: string;
  content_type?: string;
  'content-type'?: string;
  size?: number;
  // A short-lived download URL. It may carry a verifier token, so it is used
  // only for downloading and never stored, logged, or shown as a citation.
  url?: string;
  html_url?: string;
  updated_at?: string;
  locked_for_user?: boolean;
}

export interface CalendarEvent {
  id: number;
  title: string;
  description?: string | null;
  start_at?: string | null;
  end_at?: string | null;
  html_url?: string;
  updated_at?: string;
}
