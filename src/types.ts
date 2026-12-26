export interface Folder {
  id: number;
  name: string;
}
export interface Feed {
  id: number;
  url: string;
  site_url: string;
  title: string;
  description: string;
  folder_id: number | null;
  unread_count: number;
  last_checked: string | null;
  error: string | null;
}
export interface ArticleSummary {
  id: number;
  feed_id: number;
  feed_title: string;
  title: string;
  url: string;
  author: string;
  published_at: string;
  summary: string;
  is_read: boolean;
  is_saved: boolean;
  reading_progress: number;
  has_full_content: boolean;
}
export interface Article extends ArticleSummary {
  content: string;
  full_content: string | null;
}
export interface ArticleQuery {
  feed_id: number | null;
  folder_id: number | null;
  unread_only: boolean;
  saved_only: boolean;
  search: string;
  limit: number;
  offset: number;
  before_date?: string | null;
  before_id?: number | null;
}
export interface Library {
  feeds: Feed[];
  folders: Folder[];
  unread_count: number;
  saved_count: number;
  article_count: number;
}
export interface FeedPreview {
  url: string;
  site_url: string;
  title: string;
  description: string;
  articles: { title: string; published_at: string; summary: string }[];
}
export interface RefreshReport {
  added: number;
  checked: number;
  errors: string[];
}
export type Scope = { kind: "all" | "unread" | "saved" | "feed" | "folder"; id?: number };
export type Settings = Record<string, string>;
