/**
 * useModalState Hook
 * Manage modal visibility state
 * Extracted from multiple components
 */

import { useState, useCallback } from "react";

interface UseModalStateReturn {
  isVisible: boolean;
  openModal: () => void;
  closeModal: () => void;
  toggleModal: () => void;
}

export function useModalState(initialState = false): UseModalStateReturn {
  const [isVisible, setIsVisible] = useState(initialState);

  const openModal = useCallback(() => {
    setIsVisible(true);
  }, []);

  const closeModal = useCallback(() => {
    setIsVisible(false);
  }, []);

  const toggleModal = useCallback(() => {
    setIsVisible(prev => !prev);
  }, []);

  return {
    isVisible,
    openModal,
    closeModal,
    toggleModal,
  };
}
