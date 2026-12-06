/**
 * useUserSearchFlow Hook
 * Manages user search modal logic: search, filtering, selection for creating conversations
 * Supports both single user selection (direct chat) and multiple selection (group chat)
 */

import { useState, useCallback, useMemo } from "react";
import type { User } from "@/db/types";
import { searchableUserQuery } from "@/shared/userSearchQuery";

interface UseUserSearchFlowReturn {
  // State
  searchQuery: string;
  selectedUsers: User[];
  isSearching: boolean;

  // Derived
  filteredUsers: User[];
  hasSelectedUsers: boolean;
  isSingleSelection: boolean;

  // Handlers
  handleSearchChange: (query: string) => void;
  handleUserSelect: (user: User) => void;
  handleUserDeselect: (userId: string) => void;
  handleToggleUser: (user: User) => void;
  handleClearSelection: () => void;
  handleConfirm: () => void;
  handleReset: () => void;
}

/**
 * Custom hook for managing user search modal logic
 * Used for creating new conversations or group chats
 */
export const useUserSearchFlow = (
  allUsers: User[],
  onConfirm?: (users: User[]) => void,
  options: { filterLocally: boolean } = { filterLocally: true },
): UseUserSearchFlowReturn => {
  const { filterLocally } = options;
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedUsers, setSelectedUsers] = useState<User[]>([]);
  const [isSearching, setIsSearching] = useState(false);

  // Narrow the list by what was typed — only for a list the DEVICE holds (the
  // friends picker): part of a name is looked for on the device, among the people
  // it already knows. A lookup's result is the server's exact
  // answer for what was typed — an id with no name yet — and a substring filter
  // over it would drop the very account that was found.
  const filteredUsers = useMemo(() => {
    if (!filterLocally) return allUsers;
    // The username as typed: spaces and one leading `@` are not part of it, so
    // "@maria" finds maria in a friends list as it does on the server.
    const trimmed = searchableUserQuery(searchQuery);
    if (trimmed === null) {
      return allUsers;
    }
    const lowerQuery = trimmed.toLowerCase();
    return allUsers.filter(
      user =>
        user.username?.toLowerCase().includes(lowerQuery) ||
        user.display_name?.toLowerCase().includes(lowerQuery) ||
        user.user_id?.toLowerCase().includes(lowerQuery),
    );
  }, [searchQuery, allUsers, filterLocally]);

  // Check if any users selected
  const hasSelectedUsers = selectedUsers.length > 0;
  const isSingleSelection = selectedUsers.length === 1;

  // Search change handler
  const handleSearchChange = useCallback((query: string) => {
    setSearchQuery(query);
    setIsSearching(query.length > 0);
  }, []);

  // Select user handler
  const handleUserSelect = useCallback((user: User) => {
    setSelectedUsers(prev => {
      const exists = prev.find(u => u.user_id === user.user_id);
      if (exists) return prev;
      return [...prev, user];
    });
  }, []);

  // Deselect user handler
  const handleUserDeselect = useCallback((userId: string) => {
    setSelectedUsers(prev => prev.filter(u => u.user_id !== userId));
  }, []);

  // Toggle user selection (select or deselect)
  const handleToggleUser = useCallback(
    (user: User) => {
      const isSelected = selectedUsers.some(u => u.user_id === user.user_id);
      if (isSelected) {
        handleUserDeselect(user.user_id!);
      } else {
        handleUserSelect(user);
      }
    },
    [selectedUsers, handleUserSelect, handleUserDeselect],
  );

  // Clear selection handler
  const handleClearSelection = useCallback(() => {
    setSelectedUsers([]);
  }, []);

  // Confirm handler
  const handleConfirm = useCallback(() => {
    if (onConfirm && hasSelectedUsers) {
      onConfirm(selectedUsers);
      handleClearSelection();
    }
  }, [selectedUsers, hasSelectedUsers, onConfirm, handleClearSelection]);

  // Reset handler
  const handleReset = useCallback(() => {
    setSearchQuery("");
    setSelectedUsers([]);
    setIsSearching(false);
  }, []);

  return {
    // State
    searchQuery,
    selectedUsers,
    isSearching,

    // Derived
    filteredUsers,
    hasSelectedUsers,
    isSingleSelection,

    // Handlers
    handleSearchChange,
    handleUserSelect,
    handleUserDeselect,
    handleToggleUser,
    handleClearSelection,
    handleConfirm,
    handleReset,
  };
};
