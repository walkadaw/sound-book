import { Service, Signal, computed } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import Fuse, { FuseResultMatch, IFuseOptions } from 'fuse.js';
import { debounceTime, distinctUntilChanged } from 'rxjs/operators';
import { Song } from '../../interfaces/song';
import { withoutMarks } from '../chord/song-structure';
import { MatchSnippet, getMatchSnippet, replaceSimilarChars, stripPunctuation } from './search-text';

export interface SongSearchResult {
  song: Song;
  snippet: MatchSnippet | null;
}

/** Search only in the text starts from this query length: on 1-2 characters fuzzy search in lyrics is pure noise. */
const MIN_TEXT_QUERY_LENGTH = 3;

@Service()
export class FuseService {
  /** Must be called in an injection context, because the search term is debounced via rxjs interop. */
  getFilteredSong(selectedTag: Signal<number>, search: Signal<string>, allSongList: Signal<Song[]>): Signal<Song[]> {
    const results = this.getSearchResults(selectedTag, search, allSongList);

    return computed(() => results().map(({ song }) => song));
  }

  /**
   * Same as `getFilteredSong`, but also tells which parts of the text matched the search.
   *
   * Order of the results (a match in the title always goes before a match only in the text):
   *   1. the title starts with the query;
   *   2. the title contains the query;
   *   3. fuzzy match in the title;
   *   4. match only in the text (stricter threshold).
   */
  getSearchResults(
    selectedTag: Signal<number>,
    search: Signal<string>,
    allSongList: Signal<Song[]>,
  ): Signal<SongSearchResult[]> {
    const songList = computed(() => {
      const tag = selectedTag();
      const songs = allSongList();

      return tag ? songs.filter((song) => song.tag && Object.keys(song.tag).some((key) => tag === +key)) : songs;
    });

    // Normalized titles are computed once per song list, not on every keystroke.
    const normalizedTitles = computed(
      () => new Map(songList().map((song): [number, string] => [song.songId, this.normalize(song.title)])),
    );

    // Signals are lazy: the indexes are built on the first non-empty search, not on startup.
    const titleFuse = computed(() => new Fuse(songList(), this.getTitleOptions()));
    const textFuse = computed(() => new Fuse(songList(), this.getTextOptions()));

    const debouncedSearch = toSignal(toObservable(search).pipe(debounceTime(100), distinctUntilChanged()), {
      initialValue: search(),
    });

    return computed<SongSearchResult[]>(() => {
      const searchText = debouncedSearch().trim();

      if (/^\d+$/.test(searchText)) {
        return songList()
          .filter(({ songId }) => songId.toString().includes(searchText))
          .map((song): SongSearchResult => ({ song, snippet: null }));
      }
    
      if (!searchText) {
        return songList().map((song): SongSearchResult => ({ song, snippet: null }));
      }

      const query = this.normalize(searchText);

      // Text search runs first only to collect the matches for snippets and the text-only results.
      const textHits = query.length >= MIN_TEXT_QUERY_LENGTH ? textFuse().search(query) : [];
      const textMatches = new Map<number, readonly FuseResultMatch[] | undefined>(
        textHits.map((hit) => [hit.item.songId, hit.matches]),
      );

      const orderedSongs = this.rankByTitle(songList(), normalizedTitles(), titleFuse(), query);
      const titleIds = new Set(orderedSongs.map(({ songId }) => songId));
      const textOnlySongs = textHits.map(({ item }) => item).filter(({ songId }) => !titleIds.has(songId));

      return [...orderedSongs, ...textOnlySongs].map(
        (song): SongSearchResult => ({
          song,
          snippet: getMatchSnippet(textMatches.get(song.songId), 'text', withoutMarks(song.text)),
        }),
      );
    });
  }

  /** Songs matched by the title, best first: prefix, then substring, then fuzzy. */
  private rankByTitle(
    songs: Song[],
    normalizedTitles: Map<number, string>,
    titleFuse: Fuse<Song>,
    query: string,
  ): Song[] {
    const prefixHits: { song: Song; length: number }[] = [];
    const substringHits: { song: Song; position: number; length: number }[] = [];

    for (const song of songs) {
      const title = normalizedTitles.get(song.songId) ?? '';
      const position = title.indexOf(query);

      if (position === 0) {
        prefixHits.push({ song, length: title.length });
      } else if (position > 0) {
        substringHits.push({ song, position, length: title.length });
      }
    }

    // The shorter the title, the closer it is to the query; for substrings the earlier match wins.
    prefixHits.sort((a, b) => a.length - b.length);
    substringHits.sort((a, b) => a.position - b.position || a.length - b.length);

    const exactIds = new Set([...prefixHits, ...substringHits].map(({ song }) => song.songId));
    const fuzzyHits = titleFuse
      .search(query)
      .filter(({ item }) => !exactIds.has(item.songId))
      .sort((a, b) => (a.score ?? 0) - (b.score ?? 0))
      .map(({ item }) => item);

    return [...prefixHits.map(({ song }) => song), ...substringHits.map(({ song }) => song), ...fuzzyHits];
  }

  private getTitleOptions(): IFuseOptions<Song> {
    return {
      threshold: 0.4,
      includeScore: true,
      minMatchCharLength: 2,
      ignoreLocation: true,
      keys: ['title'],
      getFn: (obj) => this.normalize(obj.title),
    };
  }

  private getTextOptions(): IFuseOptions<Song> {
    return {
      // Stricter than for the title: the text is long, so a soft threshold finds almost every song.
      threshold: 0.25,
      includeMatches: true,
      minMatchCharLength: 2,
      ignoreLocation: true,
      keys: ['text'],
      // labels like "Прыпеў:" are markup, a search for them must not find every song
      getFn: (obj) => this.replaceChar(withoutMarks(obj.text)),
    };
  }

  private normalize(str: string): string {
    return this.replaceChar(str).toLowerCase();
  }

  private replaceChar(str: string): string {
    return stripPunctuation(replaceSimilarChars(str));
  }
}