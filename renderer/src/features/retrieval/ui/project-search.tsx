import { SearchSurface, type SearchSurfaceProps } from './search/surface';

export interface ProjectSearchProps extends Omit<SearchSurfaceProps, 'folderPath'> {
  activeFolderPath: string;
}

/** Keyword search over the selected workspace folder. */
export function ProjectSearch({ activeFolderPath, ...props }: ProjectSearchProps) {
  return <SearchSurface {...props} folderPath={activeFolderPath} />;
}
