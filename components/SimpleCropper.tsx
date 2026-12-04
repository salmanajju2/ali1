import React, { useState, useRef, useEffect, useCallback } from 'react';

interface SimpleCropperProps {
    imageSrc: string;
    onCropSave: (croppedDataUrl: string) => void;
    onCancel: () => void;
}

type DragMode = 'none' | 'create' | 'move' | 'nw' | 'ne' | 'sw' | 'se';
type CropBox = { x: number; y: number; width: number; height: number };

const MIN_CROP_SIZE = 24;

const SimpleCropper: React.FC<SimpleCropperProps> = ({ imageSrc, onCropSave, onCancel }) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const imageRef = useRef<HTMLImageElement>(null);

    const [workingSrc, setWorkingSrc] = useState(imageSrc);
    const [cropBox, setCropBox] = useState<CropBox | null>(null);
    const [dragMode, setDragMode] = useState<DragMode>('none');
    const [startPos, setStartPos] = useState({ x: 0, y: 0 });
    const [initialCropBox, setInitialCropBox] = useState<CropBox | null>(null);
    const [imgLoaded, setImgLoaded] = useState(false);
    const prevImageSrcRef = useRef(imageSrc);

    useEffect(() => {
        if (prevImageSrcRef.current !== imageSrc) {
            prevImageSrcRef.current = imageSrc;
            setWorkingSrc(imageSrc);
            setCropBox(null);
            setImgLoaded(false);
        }
    }, [imageSrc]);

    useEffect(() => {
        const img = imageRef.current;
        if (img && img.complete && img.naturalWidth > 0 && !imgLoaded) {
            setImgLoaded(true);
        }
    }, [workingSrc, imgLoaded]);

    const getDefaultCropBox = useCallback((rect: DOMRect): CropBox => {
        const padding = Math.min(rect.width, rect.height) * 0.04;
        return {
            x: padding,
            y: padding,
            width: Math.max(MIN_CROP_SIZE, rect.width - padding * 2),
            height: Math.max(MIN_CROP_SIZE, rect.height - padding * 2),
        };
    }, []);

    const initCropBoxFromImage = useCallback(() => {
        if (!imageRef.current) return;
        const rect = imageRef.current.getBoundingClientRect();
        if (rect.width > 10 && rect.height > 10) {
            setCropBox(getDefaultCropBox(rect));
        }
    }, [getDefaultCropBox]);

    useEffect(() => {
        if (!imgLoaded || cropBox) return;
        let raf2 = 0;
        const raf1 = window.requestAnimationFrame(() => {
            raf2 = window.requestAnimationFrame(() => {
                initCropBoxFromImage();
            });
        });
        return () => {
            window.cancelAnimationFrame(raf1);
            if (raf2) window.cancelAnimationFrame(raf2);
        };
    }, [imgLoaded, cropBox, initCropBoxFromImage]);

    const handleRotate = (deltaDegrees: 90 | -90) => {
        if (!imageRef.current || !imgLoaded) return;
        const img = imageRef.current;
        if (!img.naturalWidth || !img.naturalHeight) return;

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        canvas.width = img.naturalHeight;
        canvas.height = img.naturalWidth;
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate((deltaDegrees * Math.PI) / 180);
        ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);

        setImgLoaded(false);
        setCropBox(null);
        setWorkingSrc(canvas.toDataURL('image/png'));
    };

    const getPointerPosFromClient = (clientX: number, clientY: number) => {
        if (!imageRef.current) return { x: 0, y: 0 };
        const rect = imageRef.current.getBoundingClientRect();
        return {
            x: clientX - rect.left,
            y: clientY - rect.top,
        };
    };

    const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>, mode: DragMode) => {
        e.preventDefault();
        e.stopPropagation();
        if (!imageRef.current) return;

        const rect = imageRef.current.getBoundingClientRect();
        const pos = getPointerPosFromClient(e.clientX, e.clientY);
        pos.x = Math.max(0, Math.min(pos.x, rect.width));
        pos.y = Math.max(0, Math.min(pos.y, rect.height));

        setDragMode(mode);
        setStartPos(pos);
        setInitialCropBox(cropBox ? { ...cropBox } : null);
    };

    useEffect(() => {
        if (dragMode === 'none') return;

        const handleWindowPointerMove = (e: PointerEvent) => {
            if (!imageRef.current) return;
            const rect = imageRef.current.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;

            const currentPos = getPointerPosFromClient(e.clientX, e.clientY);
            const clampedX = Math.max(0, Math.min(currentPos.x, rect.width));
            const clampedY = Math.max(0, Math.min(currentPos.y, rect.height));
            const deltaX = clampedX - startPos.x;
            const deltaY = clampedY - startPos.y;

            if (dragMode === 'create') {
                const newX = Math.min(startPos.x, clampedX);
                const newY = Math.min(startPos.y, clampedY);
                const newWidth = Math.abs(clampedX - startPos.x);
                const newHeight = Math.abs(clampedY - startPos.y);
                setCropBox({ x: newX, y: newY, width: newWidth, height: newHeight });
            } else if (dragMode === 'move' && initialCropBox) {
                let newX = initialCropBox.x + deltaX;
                let newY = initialCropBox.y + deltaY;
                if (newX < 0) newX = 0;
                if (newY < 0) newY = 0;
                if (newX + initialCropBox.width > rect.width) newX = rect.width - initialCropBox.width;
                if (newY + initialCropBox.height > rect.height) newY = rect.height - initialCropBox.height;
                setCropBox({ ...initialCropBox, x: newX, y: newY });
            } else if (initialCropBox) {
                let { x, y, width, height } = initialCropBox;
                const right = initialCropBox.x + initialCropBox.width;
                const bottom = initialCropBox.y + initialCropBox.height;

                if (dragMode === 'nw') {
                    x = Math.min(clampedX, right - MIN_CROP_SIZE);
                    y = Math.min(clampedY, bottom - MIN_CROP_SIZE);
                    width = right - x;
                    height = bottom - y;
                } else if (dragMode === 'ne') {
                    y = Math.min(clampedY, bottom - MIN_CROP_SIZE);
                    width = Math.max(MIN_CROP_SIZE, clampedX - initialCropBox.x);
                    height = bottom - y;
                } else if (dragMode === 'sw') {
                    x = Math.min(clampedX, right - MIN_CROP_SIZE);
                    width = right - x;
                    height = Math.max(MIN_CROP_SIZE, clampedY - initialCropBox.y);
                } else if (dragMode === 'se') {
                    width = Math.max(MIN_CROP_SIZE, clampedX - initialCropBox.x);
                    height = Math.max(MIN_CROP_SIZE, clampedY - initialCropBox.y);
                }

                setCropBox({ x, y, width, height });
            }
        };

        const handleWindowPointerUp = () => {
            if (dragMode === 'create' && imageRef.current) {
                const rect = imageRef.current.getBoundingClientRect();
                setCropBox(current => {
                    if (!current || current.width < MIN_CROP_SIZE || current.height < MIN_CROP_SIZE) {
                        return initialCropBox || getDefaultCropBox(rect);
                    }
                    return current;
                });
            }
            setDragMode('none');
        };

        window.addEventListener('pointermove', handleWindowPointerMove);
        window.addEventListener('pointerup', handleWindowPointerUp);
        window.addEventListener('pointercancel', handleWindowPointerUp);

        return () => {
            window.removeEventListener('pointermove', handleWindowPointerMove);
            window.removeEventListener('pointerup', handleWindowPointerUp);
            window.removeEventListener('pointercancel', handleWindowPointerUp);
        };
    }, [dragMode, startPos, initialCropBox, getDefaultCropBox]);

    const handleSave = () => {
        if (!imageRef.current) return;
        const img = imageRef.current;

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const nativeWidth = img.naturalWidth;
        const nativeHeight = img.naturalHeight;
        const displayWidth = img.getBoundingClientRect().width;
        const displayHeight = img.getBoundingClientRect().height;

        if (!nativeWidth || !nativeHeight || !displayWidth || !displayHeight) return;

        const scaleX = nativeWidth / displayWidth;
        const scaleY = nativeHeight / displayHeight;

        if (cropBox && cropBox.width >= MIN_CROP_SIZE && cropBox.height >= MIN_CROP_SIZE) {
            const sx = Math.max(0, cropBox.x * scaleX);
            const sy = Math.max(0, cropBox.y * scaleY);
            const sWidth = Math.min(nativeWidth - sx, cropBox.width * scaleX);
            const sHeight = Math.min(nativeHeight - sy, cropBox.height * scaleY);

            canvas.width = Math.max(1, Math.round(sWidth));
            canvas.height = Math.max(1, Math.round(sHeight));
            ctx.drawImage(img, sx, sy, sWidth, sHeight, 0, 0, canvas.width, canvas.height);
        } else {
            canvas.width = nativeWidth;
            canvas.height = nativeHeight;
            ctx.drawImage(img, 0, 0, nativeWidth, nativeHeight);
        }

        const croppedDataUrl = canvas.toDataURL('image/png');
        onCropSave(croppedDataUrl);
    };

    return (
        <div className="fixed inset-0 z-[100] flex flex-col items-center justify-center p-4 bg-black/90 backdrop-blur-md animate-in fade-in duration-300">
            <h3 className="text-white text-xl font-bold mb-1 tracking-tight">Crop Your Slip</h3>
            <p className="text-gray-400 text-sm mb-4 text-center max-w-xs">Drag the corner circles to crop, or rotate to straighten.</p>

            <div className="relative p-5 overflow-hidden rounded-2xl flex items-center justify-center max-w-full">
                <div
                    ref={containerRef}
                    className="relative bg-black rounded-lg shadow-2xl touch-none select-none flex items-center justify-center"
                    onPointerDown={(e) => {
                        if (e.target === containerRef.current) {
                            handlePointerDown(e, 'create');
                        }
                    }}
                >
                    {/* Base Image */}
                    <img
                        ref={imageRef}
                        src={workingSrc}
                        alt="Crop Base"
                        className="block max-w-[85vw] max-h-[58vh] w-auto h-auto pointer-events-none rounded-lg"
                        onLoad={() => setImgLoaded(true)}
                        draggable="false"
                    />

                    {/* Dark Overlay & Crop Box */}
                    {imgLoaded && cropBox && (
                        <div
                            className="absolute bg-blue-500/10 border-2 border-blue-400 shadow-[0_0_0_9999px_rgba(0,0,0,0.65)] cursor-move touch-none"
                            style={{
                                left: `${cropBox.x}px`,
                                top: `${cropBox.y}px`,
                                width: `${cropBox.width}px`,
                                height: `${cropBox.height}px`,
                            }}
                            onPointerDown={(e) => handlePointerDown(e, 'move')}
                        >
                            {/* Corner Handles */}
                            <div
                                className="absolute top-0 left-0 w-9 h-9 bg-white border-2 border-blue-500 rounded-full transform -translate-x-1/2 -translate-y-1/2 cursor-nwse-resize shadow-md touch-none flex items-center justify-center z-10"
                                onPointerDown={(e) => handlePointerDown(e, 'nw')}
                            >
                                <div className="w-2 h-2 bg-blue-500 rounded-full" />
                            </div>
                            <div
                                className="absolute top-0 right-0 w-9 h-9 bg-white border-2 border-blue-500 rounded-full transform translate-x-1/2 -translate-y-1/2 cursor-nesw-resize shadow-md touch-none flex items-center justify-center z-10"
                                onPointerDown={(e) => handlePointerDown(e, 'ne')}
                            >
                                <div className="w-2 h-2 bg-blue-500 rounded-full" />
                            </div>
                            <div
                                className="absolute bottom-0 left-0 w-9 h-9 bg-white border-2 border-blue-500 rounded-full transform -translate-x-1/2 translate-y-1/2 cursor-nesw-resize shadow-md touch-none flex items-center justify-center z-10"
                                onPointerDown={(e) => handlePointerDown(e, 'sw')}
                            >
                                <div className="w-2 h-2 bg-blue-500 rounded-full" />
                            </div>
                            <div
                                className="absolute bottom-0 right-0 w-9 h-9 bg-white border-2 border-blue-500 rounded-full transform translate-x-1/2 translate-y-1/2 cursor-nwse-resize shadow-md touch-none flex items-center justify-center z-10"
                                onPointerDown={(e) => handlePointerDown(e, 'se')}
                            >
                                <div className="w-2 h-2 bg-blue-500 rounded-full" />
                            </div>
                        </div>
                    )}
                </div>
            </div>

            <div className="relative z-20 flex gap-2.5 mt-4 w-full max-w-sm">
                <button
                    type="button"
                    onClick={() => handleRotate(-90)}
                    disabled={!imgLoaded}
                    className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2.5 bg-white/10 hover:bg-white/20 text-white rounded-xl text-xs font-semibold transition-all border border-white/15 active:scale-95 disabled:opacity-40"
                >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6" />
                    </svg>
                    Rotate Left
                </button>
                <button
                    type="button"
                    onClick={() => handleRotate(90)}
                    disabled={!imgLoaded}
                    className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2.5 bg-white/10 hover:bg-white/20 text-white rounded-xl text-xs font-semibold transition-all border border-white/15 active:scale-95 disabled:opacity-40"
                >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 10H11a8 8 0 00-8 8v2m18-10l-6 6m6-6l-6-6" />
                    </svg>
                    Rotate Right
                </button>
                <button
                    type="button"
                    onClick={initCropBoxFromImage}
                    disabled={!imgLoaded}
                    className="px-3 py-2.5 bg-white/10 hover:bg-white/20 text-white rounded-xl text-xs font-semibold transition-all border border-white/15 active:scale-95 disabled:opacity-40"
                >
                    Reset
                </button>
            </div>

            <div className="relative z-20 flex gap-4 mt-3 w-full max-w-sm">
                <button
                    type="button"
                    onClick={onCancel}
                    className="flex-1 px-4 py-3.5 bg-white/10 hover:bg-white/20 text-white rounded-xl font-semibold transition-all border border-white/10 backdrop-blur-sm active:scale-95"
                >
                    Cancel
                </button>
                <button
                    type="button"
                    onClick={handleSave}
                    className="flex-1 px-4 py-3.5 bg-blue-500 hover:bg-blue-600 text-white rounded-xl font-semibold transition-all shadow-[0_0_20px_rgba(59,130,246,0.5)] active:scale-95"
                >
                    {cropBox && cropBox.width >= MIN_CROP_SIZE ? 'Crop & Save' : 'Save Full'}
                </button>
            </div>
        </div>
    );
};

export default SimpleCropper;
