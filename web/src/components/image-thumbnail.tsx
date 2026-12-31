"use client";

import { useEffect, useMemo, useState } from "react";

import { request } from "@/lib/request";
import { cn } from "@/lib/utils";

type ImageThumbnailProps = {
  src: string;
  thumbnailSrc?: string;
  alt?: string;
  className?: string;
  imageClassName?: string;
};

function resolveLocalThumbnailPath(path: string) {
  return path.startsWith("/image-thumbnails/") ? request.getUri({ url: path }) : path;
}

export function getImageThumbnailUrl(src: string, thumbnailSrc?: string) {
  const explicit = String(thumbnailSrc || "").trim();
  if (explicit) {
    return resolveLocalThumbnailPath(explicit);
  }
  const value = String(src || "").trim();
  if (!value || value.startsWith("data:") || value.startsWith("blob:")) {
    return value;
  }
  const clean = value.split("?", 1)[0].split("#", 1)[0];
  const marker = "/images/";
  const index = clean.indexOf(marker);
  if (index >= 0) {
    const rel = clean.slice(index + marker.length).replace(/^\/+/, "");
    return rel ? resolveLocalThumbnailPath(`/image-thumbnails/${rel}`) : value;
  }
  if (clean.startsWith("images/")) {
    const rel = clean.slice("images/".length).replace(/^\/+/, "");
    return rel ? resolveLocalThumbnailPath(`/image-thumbnails/${rel}`) : value;
  }
  return value;
}

export function ImageThumbnail({ src, thumbnailSrc, alt = "", className, imageClassName }: ImageThumbnailProps) {
  const initialSrc = useMemo(() => getImageThumbnailUrl(src, thumbnailSrc), [src, thumbnailSrc]);
  const [currentSrc, setCurrentSrc] = useState(initialSrc);

  useEffect(() => {
    setCurrentSrc(initialSrc);
  }, [initialSrc]);

  return (
    <span className={cn("block overflow-hidden bg-surface-sunken", className)}>
      <img
        src={currentSrc}
        alt={alt}
        className={cn("h-full w-full object-cover", imageClassName)}
        loading="lazy"
        decoding="async"
        onError={() => {
          if (currentSrc !== src) {
            setCurrentSrc(src);
          }
        }}
      />
    </span>
  );
}
