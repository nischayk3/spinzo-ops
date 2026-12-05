import React from 'react';
import { View } from 'react-native';

interface WorkflowStepsProps {
  steps: string[];
  currentIndex: number;
}

export const WorkflowSteps = React.memo(function WorkflowSteps({ steps, currentIndex }: WorkflowStepsProps) {
  return (
    <View className="flex-row items-center gap-1.5 mt-2">
      {steps.map((step, idx) => {
        if (idx < currentIndex) {
          // Completed
          return <View key={idx} className="w-2.5 h-2.5 rounded-full bg-[#10b981]" />;
        } else if (idx === currentIndex) {
          // Current (static dot — avoids infinite 60fps Reanimated worklets per card)
          return <View key={idx} className="w-3 h-3 rounded-full bg-[#994bff] border-2 border-[#d8b4fe]" />;
        } else {
          // Pending
          return <View key={idx} className="w-2.5 h-2.5 rounded-full bg-gray-200" />;
        }
      })}
    </View>
  );
});
