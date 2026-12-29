import React from 'react';
import { StyleSheet, Text, View, ViewProps } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { colors } from '@constants/colors';

type DMCardProps = ViewProps & {
  title?: string;
  subtitle?: string;
  headerRight?: React.ReactNode;
};

export const DMCard: React.FC<DMCardProps> = ({ title, subtitle, headerRight, style, children, ...rest }) => (
  <LinearGradient
    colors={[colors.cardBorderStart, colors.cardBorderEnd]}
    start={{ x: 0, y: 0 }}
    end={{ x: 1, y: 1 }}
    style={[styles.gradient, style]}
    {...rest}
  >
    <View style={styles.cardContent}>
      {title || headerRight ? (
        <View style={styles.header}>
          {title ? <Text style={styles.title}>{title}</Text> : <View />}
          {headerRight}
        </View>
      ) : null}
      {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
      {children}
    </View>
  </LinearGradient>
);

const styles = StyleSheet.create({
  gradient: {
    borderRadius: 24,
    padding: 1,
    marginVertical: 8
  },
  cardContent: {
    borderRadius: 24,
    padding: 20,
    backgroundColor: colors.card
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: 8,
  },
  title: {
    color: colors.text,
    fontWeight: '700',
    fontSize: 16,
    marginBottom: 0
  },
  subtitle: {
    color: colors.subtext,
    fontSize: 14,
    marginBottom: 12
  }
});
